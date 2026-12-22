/** Contract 34. The public relay is a signer, never a Peers device.
 * Even signed traffic can reach only these OAuth and MCP methods. */
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantOAuth } from "./assistant-oauth.ts";
import { assistantRpc } from "./assistant-rpc.ts";
import type { AssistantStore } from "./assistant-store.ts";
import type { AssistantTools } from "./assistant-tools.ts";
import { MAX_BODY, MAX_ENVELOPE, WIRE_PREFIX, httpsOrigin, permittedHeaders, route, serviceRoute,
  type RelayReply, type RelayRequest } from "./assistant-wire.ts";

type BridgeConfig = { origin: string; key: KeyObject };
const MAX_SKEW = 30_000;

export function bridgeConfig(stateDir: string): BridgeConfig | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(join(stateDir,"assistant-bridge.json"),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 2048 || (info.mode & 0o022) || (process.getuid && info.uid !== process.getuid())) throw new Error();
    const conf = JSON.parse(readFileSync(fd,"utf8"));
    if (!httpsOrigin(conf?.origin) || Object.keys(conf).length !== 2 || typeof conf.public_key !== "string"
      || !/^[A-Za-z0-9+/]{59}=$/.test(conf.public_key)) throw new Error();
    const key = createPublicKey({key:Buffer.from(conf.public_key,"base64"),format:"der",type:"spki"});
    if (key.asymmetricKeyType !== "ed25519" || key.export({type:"spki",format:"der"}).toString("base64") !== conf.public_key) throw new Error();
    return {origin:conf.origin,key};
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") console.warn("Assistant connector disabled. Check the private bridge configuration.");
    return undefined;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export class AssistantBridge {
  private readonly store: AssistantStore;
  private readonly tools: AssistantTools;
  private readonly auth: AssistantOAuth;
  private readonly key: KeyObject;

  constructor(store: AssistantStore, tools: AssistantTools, config: BridgeConfig) {
    this.store = store;
    this.tools = tools;
    this.auth = new AssistantOAuth(store);
    this.key = config.key;
  }

  private open(frame: Record<string,unknown>): RelayRequest | undefined {
    const {message,signature} = frame;
    if (Object.keys(frame).length !== 2 || typeof message !== "string" || message.length > MAX_ENVELOPE
      || typeof signature !== "string" || !/^[a-zA-Z0-9_-]{86}$/.test(signature)
      || !verify(null,Buffer.from(WIRE_PREFIX+message),this.key,Buffer.from(signature,"base64url"))) return;
    const req = JSON.parse(message);
    if (!req || typeof req !== "object") return;
    const {at,nonce,audience,target,method,body,headers,service} = req;
    const path = route(method,target);
    if (!path) return;
    if (serviceRoute(path)) {
      if (Object.keys(req).length !== 8 || (service !== "grok" && service !== "claude")) return;
    } else if (Object.keys(req).length !== 7 || service !== undefined) return;
    const now = this.store.now();
    if (!Number.isSafeInteger(at) || Math.abs(at-now) > MAX_SKEW || audience !== this.store.endpoint
      || typeof nonce !== "string" || !/^[a-zA-Z0-9_-]{32}$/.test(nonce)
      || typeof body !== "string" || Buffer.byteLength(body)>MAX_BODY || (method !== "POST" && body)
      || !headers || typeof headers !== "object" || Array.isArray(headers)) return;
    const allow = permittedHeaders(path,method);
    for (const [k,v] of Object.entries(headers)) {
      if (!allow.includes(k) || typeof v !== "string" || v.length > 4096 || /[\x00-\x1f\x7f]/.test(v)) return;
    }
    // Insert before dispatch and outside the tool transaction. Network retries
    // cannot replay a request even when parsing or its eventual write failed.
    if (!this.store.db.prepare("INSERT OR IGNORE INTO assistant_nonces(nonce,expires_at) VALUES(?,?)")
      .run(nonce,at+MAX_SKEW+1).changes) return;
    return {target,method,body,headers,service};
  }

  handle(frame: Record<string,unknown>): RelayReply | undefined {
    let req;
    try {
      if (!this.store.checkTrust()) return;
      req = this.open(frame);
    } catch { return; }
    if (!req) return;
    try { return this.dispatch(req); }
    catch { return {status:503,body:{error:"temporarily_unavailable"}}; }
  }

  private dispatch(req: RelayRequest): RelayReply {
    const {headers,method,target} = req;
    if ("origin" in headers && headers.origin!==this.auth.origin) return {status:403,body:{error:"invalid_origin"}};
    switch (route(method,target)) {
      case "/.well-known/oauth-protected-resource":
      case "/.well-known/oauth-protected-resource/mcp":
        return {status:200,body:this.auth.protectedResource()};
      case "/.well-known/oauth-authorization-server":
        return {status:200,body:this.auth.metadata()};
      case "/authorize": return method==="POST" ? this.auth.approve(req) : this.auth.begin(new URL(target,this.auth.origin).searchParams);
      case "/token": return this.auth.exchange(req);
      case "/revoke": return this.auth.exchange(req,true);
      case "/mcp": {
        const c = this.auth.bearer(headers.authorization);
        if (!c || req.service !== c.client) return this.auth.challenge();
        if (method !== "POST") return {status:405,headers:{allow:"POST"}};
        if (headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") return {status:415};
        if (headers.accept && !headers.accept.toLowerCase().split(",").some(x =>
          ["application/json","application/*","*/*"].includes(x.split(";")[0].trim()) && !/;\s*q=0(?:\.0*)?(?:\s*;|\s*$)/i.test(x))) return {status:406};
        let body;
        try { body = JSON.parse(req.body); }
        catch { return {status:400,body:{id:null,jsonrpc:"2.0",error:{code:-32700,message:"Parse error"}}}; }
        return assistantRpc(body,this.tools.access(c),headers);
      }
      default: return {status:404};
    }
  }
}
