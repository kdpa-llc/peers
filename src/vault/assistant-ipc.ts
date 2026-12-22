/** Contract 34. Only an explicit exchange accepts a signed envelope. Keep
 * its listener and the device API on separate transports and credentials. */
import { chmodSync, lstatSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { dirname, isAbsolute } from "node:path";
import type { AssistantBridge } from "./assistant-bridge.ts";
import { MAX_ENVELOPE, type Envelope, type RelayReply } from "./assistant-wire.ts";

function socketPath(path: string): string {
  // Leave room for the Unix-domain terminator on macOS too. No ambiguous
  // truncation, abstract addresses or URLs.
  if (!isAbsolute(path) || path.includes("\0") || Buffer.byteLength(path) > 103) {
    throw new Error("Choose a short absolute path to a private Unix socket.");
  }
  return path;
}

export async function listenPrivate(server: Server, file: string): Promise<Server> {
  const parent = lstatSync(dirname(socketPath(file)));
  if (!parent.isDirectory() || (parent.mode & 0o027) || (process.getuid && parent.uid !== process.getuid())) {
    throw new Error("Use a dedicated directory owned by the service with mode 0750 or 0700.");
  }
  // The parent restricts access from bind onwards. Never unlink a preexisting socket.
  await new Promise<void>((resolve,reject)=>{
    server.once("error",reject);
    server.listen(file,()=>{
      server.off("error",reject);
      try { chmodSync(file,0o660); resolve(); }
      catch (error) { server.close(); reject(error); }
    });
  });
  return server;
}

export async function listenExchange(bridge: AssistantBridge, file: string): Promise<Server> {
  const server = createServer({requestTimeout:10_000,headersTimeout:5_000,connectionsCheckingInterval:1000,
    maxHeaderSize:2048,keepAliveTimeout:1000},async (req,res)=>{
    const end = (status:number, body:unknown = {}) => {
      res.writeHead(status,{"content-type":"application/json","cache-control":"no-store",connection:"close"});
      res.end(JSON.stringify(body));
    };
    if (req.method !== "POST" || req.url !== "/envelope" || req.headers["content-type"] !== "application/json"
      || req.headers.cookie || req.headers.origin || req.headers.authorization || req.headers["transfer-encoding"]) {
      return end(404);
    }
    const n = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(n) || n<1 || n>MAX_ENVELOPE) return end(413);
    try {
      const chunks: Buffer[] = [];
      for await (const bytes of req) chunks.push(bytes);
      const frame = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) return end(403);
      const reply = bridge.handle(frame);
      if (!reply) return end(403);
      end(200,reply);
    } catch { if (!res.headersSent) end(400); else res.destroy(); }
  });
  server.maxConnections = 24;
  return listenPrivate(server,file);
}

export function sendEnvelope(file: string, frame: Envelope): Promise<{httpStatus:number; json:RelayReply}> {
  const body = JSON.stringify(frame);
  const size = Buffer.byteLength(body);
  if (size>MAX_ENVELOPE) throw new Error("Envelope too large.");
  return new Promise((resolve,reject)=>{
    const req = request({socketPath:socketPath(file),agent:false,method:"POST",path:"/envelope",
      headers:{"content-type":"application/json","content-length":size},signal:AbortSignal.timeout(10_000)},res=>{
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data",(bytes: Buffer)=>{
        total += bytes.length;
        if (total > 1024*1024) res.destroy(new Error("Response too large."));
        else chunks.push(bytes);
      });
      res.on("error",reject);
      res.on("end",()=>{
        try {
          if (res.headers["content-type"] !== "application/json") throw new Error();
          resolve({httpStatus:res.statusCode!,json:JSON.parse(Buffer.concat(chunks).toString("utf8"))});
        } catch { reject(new Error("Invalid exchange response.")); }
      });
    });
    req.on("error",reject);
    req.end(body);
  });
}

export function privateDelivery(file: string) {
  socketPath(file);
  return async (frame: Envelope): Promise<RelayReply> => {
    const {httpStatus,json} = await sendEnvelope(file,frame);
    if (httpStatus !== 200) throw new Error("Exchange unavailable.");
    return json;
  };
}
