/** Isolated paired Peers server + loopback OAuth relay. No network outside the fixture. */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { prepareExchange } from "../src/vault/assistant-exchange.ts";
import { VaultApp } from "../src/vault/app.ts";
import { createAssistantRelay } from "../src/vault/assistant-relay.ts";
import { listenExchange, privateDelivery, sendEnvelope } from "../src/vault/assistant-ipc.ts";
import { CALLBACKS, signedRequest, type RelayRequest } from "../src/vault/assistant-wire.ts";
import type { Client } from "../src/vault/assistant-store.ts";
import { DemoEngine } from "../src/vault/engine.ts";
import { VaultServer } from "../src/vault/server.ts";
import { ManualWatcher } from "../src/vault/watch.ts";
import { BASE_FILES, fixedClock, writeFiles } from "./helpers.ts";

export const networks = {claude:["192.0.2.1/32"],grok:["198.51.100.0/24"]};
export const edge = (client: Client) => ({"x-peers-edge-address":client==="claude" ? "192.0.2.1" : "198.51.100.20"});
export const origin = "https://mcp.example.test";
export const resource = origin+"/mcp";
export const json = {"content-type":"application/json"};
export const form = {"content-type":"application/x-www-form-urlencoded"};
export const nonce = () => randomBytes(32).toString("base64url");
export const hash = (text:string) => createHash("sha256").update(text).digest("base64url");
export const encode = (obj: Record<string,string>) => new URLSearchParams(obj).toString();
export const auth = (token: string) => ({...json,authorization:"Bearer "+token});

type HttpResult = {
  status: number; headers: Record<string,string|string[]|undefined>;
  data: any; text: string;
};
type Params = {method?:string; headers?:Record<string,string>; body?:string};
export function http(port: number, path: string, opts: Params = {}): Promise<HttpResult> {
  const {body="",method=opts.body === undefined ? "GET" : "POST",headers={}} = opts;
  return new Promise((resolve,reject)=>{
    const req = request({host:"127.0.0.1",port,path,method,headers:{"content-length":Buffer.byteLength(body),...headers},
      signal:AbortSignal.timeout(12_000)},res=>{
      let text="";
      res.setEncoding("utf8");
      res.on("data",d=>text+=d);
      res.on("error",reject);
      res.on("end",()=>{
        try {
          const data = text && res.headers["content-type"]?.includes("application/json") ? JSON.parse(text) : undefined;
          resolve({status:res.statusCode!,headers:res.headers,data,text});
        } catch { reject(new Error("Invalid JSON response")); }
      });
    });
    req.on("error",reject);
    req.end(body);
  });
}

export async function connector(t: TestContext, extra: Record<string,string> = {}) {
  const dir = mkdtempSync(join(tmpdir(),"peers-assistant-"));
  const root = join(dir,"vault"), state = join(dir,"state");
  const clock = fixedClock("2026-12-15T22:00:00.000Z");
  const now = ()=>clock.now().getTime();
  const {privateKey,publicKey} = generateKeyPairSync("ed25519");
  const public_key = publicKey.export({type:"spki",format:"der"}).toString("base64");
  mkdirSync(root,{mode:0o700});
  mkdirSync(state,{mode:0o700});
  prepareExchange(root,state);
  writeFiles(root,{...BASE_FILES,...extra});
  writeFiles(state,{"assistant-bridge.json":JSON.stringify({origin,public_key})});
  const engine = new DemoEngine({vaultRoot:root,delayMs:0,now:()=>clock.now()});
  const app = await VaultApp.open({root,stateDir:state,clock,engine,assistantExchange:true,watcher:new ManualWatcher(),appSandbox:"none"});
  const server = new VaultServer(app,{port:0});
  const port = await server.listen();
  const socket=join(dir,"exchange.sock");
  const ipc=await listenExchange(app.assistants.bridge!,socket);
  const envelope=(frame: unknown)=>sendEnvelope(socket,frame as ReturnType<typeof signedRequest>);
  const relay = createAssistantRelay({origin,key:privateKey,now,networks,deliver:privateDelivery(socket)});
  await new Promise<void>((ok,fail)=>relay.once("error",fail).listen(0,"127.0.0.1",ok));
  const relayPort = (relay.address() as {port:number}).port;
  t.after(async()=>{
    await new Promise<void>(ok=>relay.close(()=>ok()));
    await new Promise<void>(ok=>ipc.close(()=>ok()));
    await server.close();
    await app.stop();
    rmSync(dir,{recursive:true,force:true});
  });
  const raw = (path:string, opts?:Params)=>http(port,path,opts);
  const outside = (path:string, opts?:Params)=>http(relayPort,path,{...opts,headers:{host:new URL(origin).host,...edge("claude"),...opts?.headers}});
  const post = (path:string,data:unknown,cookie="")=>raw(path,{headers:{...json,"x-peers":"1",...(cookie?{cookie}:{})},body:JSON.stringify(data)});
  const pair = async (uid:string) => {
    const result = await post("/api/pair",{code:server.createPairingCode(uid),name:"Test"});
    assert.equal(result.status,200);
    return (result.headers["set-cookie"] as string[])[0].split(";")[0];
  };
  const owner = await pair(app.primaryOwnerId);
  const get = (path:string,cookie=owner)=>raw(path,{headers:{cookie}});
  const op = (action:string,data:Record<string,unknown>,cookie=owner)=>post("/api/connections/"+action,data,cookie);
  const admin = async (action:string,data:Record<string,unknown>,cookie=owner)=>{
    const r = await op(action,data,cookie);
    assert.equal(r.status,200,action+" returned "+r.status+" "+(r.data?.error ?? ""));
    return r.data;
  };
  const list = async (cookie=owner)=>(await get("/api/connections",cookie)).data;
  const sign = (req:RelayRequest,at=now())=>signedRequest(req,origin,privateKey,at);
  const ids = new Map<string,Client>();
  const tokens = new Map<string,Client>();
  const issue = async (client:Client,cookie=owner,limit=100)=>{
    const link = await admin("link",{client,label:"Fixture "+client,days:7,limit},cookie);
    ids.set(link.client_id,client);
    return link;
  };
  const flow = async (client:Client,link?:{client_id:string;client_secret:string})=>{
    const issued = link ?? await issue(client);
    const {client_id,client_secret}=issued;
    const redirect_uri=CALLBACKS[client];
    const verifier=nonce(), state=nonce();
    const params = {client_id,redirect_uri,state,code_challenge:hash(verifier),code_challenge_method:"S256",response_type:"code",scope:"peers",resource};
    const consent = await outside("/authorize?"+encode(params));
    assert.equal(consent.status,200);
    const flow = /name="flow" value="([A-Za-z0-9_-]+)"/.exec(consent.text)![1];
    const cookie = (consent.headers["set-cookie"] as string[])[0].split(";")[0];
    const submit = (link:string,decision="link",h:Record<string,string>={})=>outside("/authorize",{
      headers:{...form,cookie,origin,...h},body:encode({link,flow,decision}),
    });
    return {params,verifier,submit,consent,client_secret};
  };
  const exchange = async (args: Record<string,string>, headers:Record<string,string>={},path="/token")=>{
    const provider = ids.get(args.client_id) ?? "claude";
    const res=await outside(path,{headers:{...form,...edge(provider),...headers},body:encode(args)});
    if (res.data?.access_token) tokens.set(res.data.access_token,provider);
    return res;
  };
  const connect = async (client:Client,cookie=owner,limit=100)=>{
    const link = await issue(client,cookie,limit);
    const f = await flow(client,link);
    const r = await f.submit(link.code);
    assert.equal(r.status,303);
    const redirect = new URL(r.headers.location as string);
    assert.equal(redirect.searchParams.get("state"),f.params.state);
    assert.equal(redirect.searchParams.get("iss"),origin);
    const {client_id,redirect_uri}=f.params;
    const request = {client_id,client_secret:link.client_secret,redirect_uri,resource,code_verifier:f.verifier,
      code:redirect.searchParams.get("code")!,grant_type:"authorization_code"};
    const result = await exchange(request);
    assert.equal(result.status,200);
    return {id:link.id as string,token:result.data.access_token as string,refresh:result.data.refresh_token as string,request};
  };
  const rpc = (token:string,method:string,params:Record<string,unknown>={})=>outside("/mcp",{
    headers:{...auth(token),...edge(tokens.get(token) ?? "claude")},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),
  });
  const tool = async (token:string,name:string,args:Record<string,unknown>={},error=false)=>{
    const reply = await rpc(token,"tools/call",{name,arguments:args});
    assert.equal(reply.status,200,name);
    assert.equal(reply.data.result?.isError,error,name+" "+(reply.data.error?.message ?? reply.data.result?.structuredContent?.error?.message ?? ""));
    return reply.data.result.structuredContent;
  };
  const preview = (id:string,path:string,heading?:number)=>admin("preview",{id,path,heading});
  const share = async (id:string,path:string,opts:{changes?:boolean;capture?:boolean;heading?:number;label?:string}={})=>{
    const {version} = await preview(id,path,opts.heading);
    return admin("share",{id,path,label:"Shared",capture:false,changes:false,...opts,version});
  };
  return {dir,root,state,app,engine,clock,now,owner,raw,outside,post,pair,get,op,admin,list,sign,envelope,socket,
    issue,flow,exchange,connect,rpc,tool,preview,share,
    write:(path:string,text:string)=>writeFileSync(join(root,path),text)};
}
