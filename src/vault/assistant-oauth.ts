/** OAuth for two known cloud callbacks. No caller-provided host, client name or remote
 * metadata document is trusted. All credentials are random, scoped and stored as digests. */
import { createHash } from "node:crypto";
import { sha256 } from "./files.ts";
import { same } from "./assistant-shares.ts";
import { AssistantStore, opaque, type Client, type Connection } from "./assistant-store.ts";

import { CALLBACKS, CONSENT_COOKIE as COOKIE, type RelayRequest, type RelayReply } from "./assistant-wire.ts";
const SCOPE = "peers";
const FORM_TTL = 300_000;
const CODE_TTL = 90_000;
const ACCESS_TTL = 900_000;
const REFRESH_TTL = 30 * 86_400_000;
const VERIFIER = /^[a-zA-Z0-9_.~-]{43,128}$/;
const HASH = /^[a-zA-Z0-9_-]{43}$/;
const SECRET = /^[a-zA-Z0-9_-]{32,128}$/;

type Registration = {id:string; client:Client; callback:string; connection_id:string; secret_hash:string};
type Token = {digest:string; kind:string; client_id:string; connection_id:string; audience:string; expires_at:number; challenge:string|null};
type Flow = {client:Registration;state:string;challenge:string;expires:number;cookie:string};

const failure = (error = "invalid_request", status = 400): RelayReply => ({status,body:{error}});
function once(params: URLSearchParams): boolean {
  const keys = Array.from(params.keys());
  return new Set(keys).size===keys.length && keys.length<=24;
}
const cookie = (value: string) => COOKIE+"="+value+"; HttpOnly; Path=/; Secure; SameSite=Lax; Max-Age="+(value ? "300":"0");
function form(req: RelayRequest): URLSearchParams | undefined {
  if (req.headers["content-type"]?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded") return;
  const data = new URLSearchParams(req.body);
  if (once(data)) return data;
}

/** Only server strings and a random base64url challenge appear in this page. */
function consentPage(client: Client, key: string, retry: boolean) {
  const who = client==="grok" ? "Grok Bot" : "Claude";
  const audience = client==="grok" ? "Other bots on this Grok account may use the connector." :
    "Other sessions on this Claude account, including Duet, may use the connector.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>Connect ${who} to Peers</title>
<style>
:root{font:17px/1.48 system-ui,sans-serif;background:#ecf5f2;color:#142f32;--paper:#fff;--accent:#00675e;--on:#fff;--edge:#94b7ae;--warn:#912414}
*{box-sizing:border-box}body{margin:0;padding:clamp(12px,5vw,64px);display:grid;justify-items:center}
main{max-width:29rem;width:100%;border-radius:23px;padding:clamp(18px,5vw,34px);background:var(--paper);box-shadow:0 6px 42px #133e3a0d}
h1{font-size:1.62rem;letter-spacing:-.035em;line-height:1.16;margin:1rem 0}
header{color:var(--accent);font-weight:750}label{font-weight:650}input,button{font:inherit;border-radius:13px;width:100%;padding:13px;margin:7px 0;border:1px solid var(--edge);color:inherit;background:transparent}
button{cursor:pointer;font-weight:650;color:var(--on);border-color:var(--accent);background:var(--accent)}
button:last-child{color:var(--accent);background:transparent;border-color:var(--edge)}
:focus-visible{outline:3px solid var(--accent);outline-offset:3px}small{display:block;margin-bottom:1rem}strong{color:var(--warn)}
@media(prefers-color-scheme:dark){:root{background:#101e20;color:#e4f4ef;--paper:#1b3033;--edge:#688e88;--accent:#86e0cc;--on:#0d2929;--warn:#ffb3a5}}
</style></head><body><main><header>Peers</header>
<h1>Connect ${who}</h1><p>${audience} No notes are shared yet. You choose what to share in Peers after linking.</p>
<small>After approval, your browser returns to <b>${new URL(CALLBACKS[client]).hostname}</b>. Cancel if this isn’t the account you opened.</small>
<form action="/authorize" method="post" autocomplete="off">
<input type="hidden" name="flow" value="${key}">
${retry ? '<p role="alert"><strong>Check the code and the account you chose in Peers.</strong></p>' : ''}
<label for="link">One-time connection code</label><input id="link" name="link" spellcheck="false" autocapitalize="characters" maxlength="40" required type="password" autocomplete="off">
<small>In Peers, open Settings → Connections and create a code for ${who}. Enter it here only if you started this connection. Keep your device pairing code private.</small>
<button type="submit" name="decision" value="link">Connect ${who}</button>
<button type="submit" name="decision" value="cancel" formnovalidate>Cancel</button></form></main></body></html>`;
}

export class AssistantOAuth {
  private readonly store: AssistantStore;
  readonly origin: string;
  private readonly flows = new Map<string,Flow>();

  constructor(store: AssistantStore) {
    this.store = store;
    this.origin = store.endpoint ? new URL(store.endpoint).origin : "";
  }

  metadata() {
    const base = this.origin;
    return {issuer:base,authorization_endpoint:base+"/authorize",token_endpoint:base+"/token",
      revocation_endpoint:base+"/revoke",
      response_types_supported:["code"],grant_types_supported:["authorization_code","refresh_token"],
      token_endpoint_auth_methods_supported:["client_secret_basic","client_secret_post"],
      code_challenge_methods_supported:["S256"],scopes_supported:[SCOPE],
      authorization_response_iss_parameter_supported:true};
  }

  protectedResource() {
    return {resource:this.store.endpoint,authorization_servers:[this.origin],scopes_supported:[SCOPE],
      bearer_methods_supported:["header"],resource_name:"Peers"};
  }

  challenge(): RelayReply {
    return {status:401,headers:{"www-authenticate":`Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp", scope="${SCOPE}"`},
      body:{error:"invalid_token"}};
  }

  private registration(id: string): Registration | undefined {
    const c = this.store.db.prepare("SELECT * FROM assistant_clients WHERE id=?").get(id) as Registration | undefined;
    return c && c.callback===CALLBACKS[c.client] ? c : undefined;
  }

  private screen(flow: Flow, retry = false): RelayReply {
    const key=opaque(32), browser=opaque(32);
    this.flows.set(key,{...flow,cookie:sha256(browser)});
    return {status:200,headers:{"content-type":"text/html; charset=utf-8","set-cookie":cookie(browser)},
      body:consentPage(flow.client.client,key,retry)};
  }

  begin(params: URLSearchParams): RelayReply {
    const now=this.store.now();
    for (const [k,v] of this.flows) if (v.expires <= now) this.flows.delete(k);
    if (this.flows.size >= 128) return failure("temporarily_unavailable",503);
    const client=this.registration(params.get("client_id") ?? "");
    const link=client && this.store.byId(client.connection_id);
    const state=params.get("state") ?? "", challenge=params.get("code_challenge") ?? "";
    const owner = link && this.store.app.getUser(link.owner);
    if (!client || !link || owner?.role !== "owner" || owner.disabled_at
      || link.state!=="pending" || link.link_until<=now || link.audience!==this.store.endpoint
      || link.client!==client.client || !once(params) || params.get("response_type")!=="code" || params.get("redirect_uri")!==client.callback
      || params.get("code_challenge_method")!=="S256" || !HASH.test(challenge)
      || !state || state.length>4096 || /[\u0000-\u001f]/.test(state)
      || (params.has("resource") && params.get("resource")!==this.store.endpoint)
      || (params.has("scope") && params.get("scope")!==SCOPE)) return failure();
    return this.screen({client,state,challenge,expires:now+FORM_TTL,cookie:""});
  }

  approve(req: RelayRequest): RelayReply {
    const fields=form(req);
    if (req.headers.origin!==this.origin || !fields) return failure();
    const key=fields.get("flow") ?? "";
    const flow=this.flows.get(key);
    const now=this.store.now();
    const cookieValue=req.headers.cookie ?? "";
    if (!flow || flow.expires<=now || !cookieValue.startsWith(COOKIE+"=")
      || !same(sha256(cookieValue.slice(COOKIE.length+1)),flow.cookie)) return failure();
    this.flows.delete(key);
    const callback=new URL(flow.client.callback);
    callback.searchParams.set("state",flow.state);
    callback.searchParams.set("iss",this.origin);
    const decision=fields.get("decision");
    if (decision==="cancel") callback.searchParams.set("error","access_denied");
    else if (decision==="link") {
      const link = (fields.get("link") ?? "").replace(/[- ]/g,"").toUpperCase();
      const code=this.store.exclusive(()=>{
        const {db}=this.store;
        const c=db.prepare(`SELECT * FROM assistant_connections WHERE link_hash=? AND client=? AND state='pending'
          AND audience=? AND link_until>? AND expires_at>?`)
          .get(sha256(link),flow.client.client,this.store.endpoint,now,now) as Connection | undefined;
        if (!c || c.id!==flow.client.connection_id || this.registration(flow.client.id)?.connection_id!==c.id) return;
        this.store.owner(c.owner);
        db.prepare("UPDATE assistant_connections SET link_hash=NULL WHERE id=?").run(c.id);
        const value = this.issue("code",flow.client,c,CODE_TTL,flow.challenge);
        this.store.audit(c,"Link approved","Awaiting confirmation",true);
        return value;
      });
      if (!code) return this.screen(flow,true);
      callback.searchParams.set("code",code);
    } else return failure();
    return {status:303,headers:{location:callback.href,"set-cookie":cookie("")}};
  }

  private issue(kind:string,client:Registration,c:Connection,lifetime:number,challenge?:string): string {
    const secret=opaque(32);
    this.store.db.prepare(`INSERT INTO assistant_oauth(digest,kind,client_id,connection_id,audience,expires_at,challenge)
      VALUES (?,?,?,?,?,?,?)`).run(sha256(secret),kind,client.id,c.id,c.audience,
        Math.min(c.expires_at,this.store.now()+lifetime),challenge ?? null);
    return secret;
  }

  private authenticateClient(req: RelayRequest, params: URLSearchParams): Registration | undefined {
    const auth = req.headers.authorization;
    let id = params.get("client_id") ?? "";
    let secret = params.get("client_secret") ?? "";
    if (auth) {
      if (!/^Basic [a-zA-Z0-9+/]+=*$/i.test(auth) || params.has("client_secret")) return;
      const parts=Buffer.from(auth.slice(6),"base64").toString("utf8").split(":");
      if (parts.length!==2 || (id && parts[0]!==id)) return;
      [id,secret]=parts;
    }
    const client=this.registration(id);
    if (!client || !SECRET.test(secret) || !same(sha256(secret),client.secret_hash)) return;
    return client;
  }

  private lookup(secret: string): Token | undefined {
    if (!SECRET.test(secret)) return;
    const t=this.store.db.prepare("SELECT * FROM assistant_oauth WHERE digest=? AND audience=? AND expires_at>?")
      .get(sha256(secret),this.store.endpoint,this.store.now()) as Token | undefined;
    return t;
  }

  bearer(header?: string): Connection | undefined {
    const parts=/^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(header ?? "");
    if (!parts) return;
    const token=this.lookup(parts[1]);
    if (token?.kind!=="access") return;
    const c=this.store.byId(token.connection_id);
    const client=this.registration(token.client_id);
    if (!c || !this.store.usable(c) || !client || client.client!==c.client || client.connection_id!==c.id) return;
    return c;
  }

  exchange(req: RelayRequest, revoke = false): RelayReply {
    const params=form(req);
    if (!params) return failure();
    const client=this.authenticateClient(req,params);
    if (!client || client.client!==req.service) return failure("invalid_client",401);
    // Older callers may omit the indicator. This issuer has exactly one resource,
    // binds it at consent and never accepts any explicit substitute.
    if (params.has("resource") && params.get("resource")!==this.store.endpoint) return failure("invalid_target");
    if (params.has("scope") && params.get("scope")!==SCOPE) return failure("invalid_scope");
    const grant=params.get("grant_type"), refresh=grant==="refresh_token";
    if (!revoke && grant!=="authorization_code" && !refresh) return failure("unsupported_grant_type");
    let changedOwner: string | undefined;
    const result=this.store.exclusive(()=>{
      const {db}=this.store;
      const row=this.lookup(params.get(revoke ? "token" : refresh ? "refresh_token":"code") ?? "");
      const c=row && this.store.byId(row.connection_id);
      const invalid = () => failure("invalid_grant");
      if (!row || client.id!==row.client_id || !c || c.client!==client.client || client.connection_id!==c.id || c.audience!==row.audience) {
        return revoke ? {status:200} : invalid();
      }
      if (revoke || (refresh && row.kind==="used_refresh")) {
        this.store.close(c,"revoked",revoke ? "Disconnected by client" : "Refresh token reused",false);
        changedOwner=c.owner;
        return revoke ? {status:200} : invalid();
      }
      const now=this.store.now();
      if (refresh) {
        if (row.kind!=="refresh" || !this.store.usable(c)) return invalid();
        db.prepare("UPDATE assistant_oauth SET kind='used_refresh' WHERE digest=?").run(row.digest);
        db.prepare("DELETE FROM assistant_oauth WHERE connection_id=? AND kind='access'").run(c.id);
      } else {
        const verifier=params.get("code_verifier") ?? "";
        if (row.kind!=="code" || c.state!=="pending" || c.link_until<=now || c.expires_at<=now
          || params.get("redirect_uri")!==client.callback || !VERIFIER.test(verifier)
          || !same(createHash("sha256").update(verifier).digest("base64url"),row.challenge ?? "")) return invalid();
        this.store.owner(c.owner);
        db.prepare("DELETE FROM assistant_oauth WHERE digest=?").run(row.digest);
        db.prepare("UPDATE assistant_connections SET state='linked' WHERE id=?").run(c.id);
        this.store.audit(c,"Connected","No files shared");
        changedOwner=c.owner;
      }
      return {status:200,body:{access_token:this.issue("access",client,c,ACCESS_TTL),
        refresh_token:this.issue("refresh",client,c,REFRESH_TTL),token_type:"Bearer",scope:SCOPE,
        expires_in:Math.max(1,Math.floor(Math.min(c.expires_at-now,ACCESS_TTL)/1000))}};
    });
    if (changedOwner) this.store.notify(changedOwner);
    return result;
  }
}
