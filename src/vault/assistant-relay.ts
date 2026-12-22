/** Optional, unprivileged reverse proxy for the Peers connector (ADR 0057).
 * Run behind a private Unix socket on the isolated sharing instance.
 * Its only inputs are a dedicated signing key and reviewed provider ranges. */
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { listenPrivate, privateDelivery } from "./assistant-ipc.ts";
import { providerLookup } from "./assistant-networks.ts";
import { CALLBACKS, CONSENT_COOKIE, MAX_BODY, MAX_ENVELOPE, httpsOrigin, permittedHeaders,
  route, serviceRoute, signedRequest, type Envelope, type RelayReply } from "./assistant-wire.ts";

type RelayOptions = {
  origin: string; key: KeyObject; networks: unknown;
  deliver: (frame: Envelope) => Promise<RelayReply>;
  now?: () => number;
};

const CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; " +
  "form-action 'self' " + Object.values(CALLBACKS).join(" ");

/** Accept only the response headers needed by these routes. Never forward a
 * Set-Cookie from Peers or a Location to a user-selected URL. */
function reply(res: ServerResponse, path: string, payload: RelayReply): void {
  const {status,body,headers} = payload;
  if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error();
  const out: Record<string,string> = {
    "cache-control":"no-store", "pragma":"no-cache", "referrer-policy":"no-referrer",
    "content-security-policy":CSP, "x-content-type-options":"nosniff", "x-frame-options":"DENY",
    "permissions-policy":"camera=(), microphone=(), geolocation=()",
  };
  const html = path === "/authorize" && status === 200 && headers?.["content-type"] === "text/html; charset=utf-8";
  if (headers) for (const [key,value] of Object.entries(headers)) {
    if (typeof value !== "string" || /[\r\n\0]/.test(value)) throw new Error();
    if (key === "www-authenticate" && status === 401 && value.startsWith("Bearer ")) out[key] = value;
    if (key === "allow" && value === "POST") out[key] = value;
    if (path === "/authorize") {
      if (key === "set-cookie" && value.startsWith(CONSENT_COOKIE+"=")) out[key] = value;
      if (key === "location" && status === 303) {
        const url = new URL(value);
        if (url.hash || url.username || url.password || !Object.values(CALLBACKS).some(x=>x===url.origin+url.pathname)) throw new Error();
        out.location = value;
      }
    }
  }
  if (status >= 300 && status < 400 && !out.location) throw new Error();
  const encoded = body === undefined ? "" : html && typeof body === "string" ? body : JSON.stringify(body);
  if (encoded) out["content-type"] = html ? "text/html; charset=utf-8" : "application/json; charset=utf-8";
  out["content-length"] = String(Buffer.byteLength(encoded));
  res.writeHead(status,out);
  res.end(encoded);
}

function readHeaders(req: IncomingMessage, path: string, method: string) {
  const headers: Record<string,string> = {};
  for (const key of permittedHeaders(path,method)) {
    const values = req.headersDistinct[key];
    if (!values) continue;
    if (values.length !== 1 || values[0].length > 4096 || /[\x00-\x1f\x7f]/.test(values[0])) throw new Error();
    if (key === "cookie") {
      const cookies = values[0].split(";").map(c=>c.trim()).filter(c=>c.startsWith(CONSENT_COOKIE+"="));
      if (cookies.length !== 1 || !/^[a-zA-Z0-9_-]{43}$/.test(cookies[0].slice(CONSENT_COOKIE.length+1))) throw new Error();
      headers.cookie = cookies[0];
    } else headers[key] = values[0];
  }
  return headers;
}

async function input(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size += chunk.length;
    if (size > MAX_BODY) return;
    chunks.push(chunk);
  }
  return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
}

/** Small global budgets. Do not trust source-IP headers from the Internet. */
function budget(burst: number, perMinute: number) {
  let credit = burst, last = performance.now();
  return () => {
    const now = performance.now();
    credit = Math.min(burst,credit+(now-last)*perMinute/60_000);
    last = now;
    if (credit < 1) return false;
    credit--;
    return true;
  };
}

export function createAssistantRelay(options: RelayOptions) {
  const {origin,key,deliver} = options;
  if (!httpsOrigin(origin) || key.type !== "private" || key.asymmetricKeyType !== "ed25519") throw new Error("Invalid connector configuration");
  const host = new URL(origin).host;
  const network = providerLookup(options.networks);
  const accept = budget(80,240), consent = budget(20,24);
  let active = 0;
  const server = createServer({headersTimeout:8_000,requestTimeout:12_000,keepAliveTimeout:4_000,
    connectionsCheckingInterval:1000,maxHeaderSize:16*1024,requireHostHeader:true}, async (req,res)=>{
    const fail = (status: number) => {
      if (res.headersSent) return void res.destroy();
      if (!req.complete) { res.setHeader("connection","close"); req.resume(); }
      reply(res,"",{status,body:{error:status===503?"temporarily_unavailable":"unavailable"}});
    };
    const method = req.method ?? "", target = req.url ?? "";
    const path = route(method,target);
    if (req.headersDistinct.host?.length !== 1 || req.headers.host?.toLowerCase() !== host) return fail(421);
    if (!path) return fail(404);
    const addresses = req.headersDistinct["x-peers-edge-address"];
    const service = serviceRoute(path) && addresses?.length === 1 ? network(addresses[0]) : undefined;
    if (serviceRoute(path) && !service) return fail(403);
    if (req.headers.origin && req.headers.origin !== origin) return fail(403);
    if (req.headers["content-encoding"] || Number(req.headers["content-length"] ?? 0) > MAX_BODY) return fail(413);
    if (active >= 20 || !accept() || (path === "/authorize" && !consent())) return fail(429);
    active++;
    try {
      let headers, body;
      try { headers = readHeaders(req,path,method); body = await input(req); }
      catch { return fail(400); }
      if (body === undefined) return fail(413);
      if (method !== "POST" && body) return fail(400);
      const frame = signedRequest({method,target,headers,body,service},origin,key,options.now?.());
      if (Buffer.byteLength(JSON.stringify(frame)) > MAX_ENVELOPE) return fail(413);
      reply(res,path,await deliver(frame));
    } catch { fail(503); }
    finally { active--; }
  });
  server.maxConnections = 64;
  server.on("upgrade",(_req,socket)=>socket.destroy());
  server.on("connect",(_req,socket)=>socket.destroy());
  return server;
}

function privateFile(file: string, max: number): Buffer {
  const fd = openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max || (stat.mode & 0o077)
      || (process.getuid && stat.uid !== process.getuid())) throw new Error();
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function readKey(file: string): KeyObject {
  const key = createPrivateKey(privateFile(file,1024));
  if (key.asymmetricKeyType !== "ed25519") throw new Error();
  return key;
}

async function main([action,origin,file,exchange,socket,networks,...extra]: string[]) {
  if (!httpsOrigin(origin) || !file || extra.length) throw new Error();
  if (action === "init" || action === "public") {
    if (exchange || socket || networks) throw new Error();
    if (action === "init") {
      const pair = generateKeyPairSync("ed25519");
      writeFileSync(file,pair.privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600,flag:"wx"});
    }
    const public_key = createPublicKey(readKey(file)).export({format:"der",type:"spki"}).toString("base64");
    process.stdout.write(JSON.stringify({origin,public_key})+"\n");
    return;
  }
  if (action !== "serve" || !exchange || exchange === socket || !socket || !isAbsolute(socket) || !networks) throw new Error();
  const server = createAssistantRelay({origin,key:readKey(file),deliver:privateDelivery(exchange),
    networks:JSON.parse(privateFile(networks,64*1024).toString("utf8"))});
  await listenPrivate(server,socket);
  process.once("SIGTERM",()=>server.close());
}

// On macOS the CLI can be reached through /var, /tmp or a package symlink.
// ESM canonicalizes the module name while argv preserves the spelling used.
function isMain(path: string | undefined): boolean {
  if (!path) return false;
  try { return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path); }
  catch { return false; } // Imported from a runner without a file entry point.
}
if (isMain(process.argv[1])) {
  main(process.argv.slice(2)).catch(()=>{
    console.error("Check the connector arguments, private files and socket directory. Use init|public ORIGIN KEY or serve ORIGIN KEY EXCHANGE_SOCKET EDGE_SOCKET NETWORKS.");
    process.exitCode = 1;
  });
}
