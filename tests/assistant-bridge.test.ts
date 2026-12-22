import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeConfig } from "../src/vault/assistant-bridge.ts";
import { providerLookup } from "../src/vault/assistant-networks.ts";
import { privateDelivery } from "../src/vault/assistant-ipc.ts";
import { CALLBACKS } from "../src/vault/assistant-wire.ts";
import { auth, connector, edge, encode, form, json, networks, nonce, origin, resource } from "./assistant-fixture.ts";
import { makeVault } from "./helpers.ts";

test("#34 disabled without a trusted bridge, even for an owner, and rejects bad public configuration",async t=>{
  const fx=await makeVault();
  t.after(()=>fx.close());
  const {app,state}=fx;
  assert.equal(app.assistants.bridge,undefined);
  assert.equal(app.assistants.list(app.primaryOwnerId).endpoint,null);
  assert.throws(()=>app.assistants.admin(app.primaryOwnerId,"link",{client:"grok",label:"Home",days:1,limit:1},()=>{}));
  for (const url of ["http://example.test","https://user@example.test","https://example.test/api","https://example.test/#","http://127.0.0.1:1234/path","http://127.0.0.1:4777","https://example.test"]) assert.throws(()=>privateDelivery(url));
  const p=join(state,"assistant-bridge.json");
  const f=await connector(t);
  const value=readFileSync(join(f.state,"assistant-bridge.json"),"utf8");
  symlinkSync(join(f.state,"assistant-bridge.json"),p);
  assert.equal(bridgeConfig(state),undefined);
  unlinkSync(p);
  writeFileSync(p,value);
  chmodSync(p,0o666);
  assert.equal(bridgeConfig(state),undefined);
  chmodSync(p,0o600);
  assert.ok(bridgeConfig(state));
  for (const invalid of [value.replace("https:","http:"),value.replace(origin,origin+"/mcp"),value.replace(origin,origin+":10000"),"{}",value+"1"]) {
    writeFileSync(p,invalid);
    assert.equal(bridgeConfig(state),undefined);
  }
});

test("#34 one signed envelope per call, no raw sessions, paths, cookies or disallowed methods",async t=>{
  const f=await connector(t);
  for (const route of ["/mcp","/authorize","/token","/.well-known/oauth-authorization-server"]) {
    const denied=await f.get(route);
    assert.equal(denied.status,404);
    assert.equal(denied.headers["set-cookie"],undefined);
  }
  const path="/api/assistant-bridge";
  const r={method:"GET",target:"/.well-known/oauth-protected-resource/mcp",headers:{},body:""};
  const frame=f.sign(r);
  assert.equal((await f.post(path,frame,f.owner)).status,404);
  assert.equal((await f.post(path,frame)).status,401);
  for(const invalid of [{},{...frame,message:frame.message+" "},f.sign(r,f.now()-30001),f.sign(r,f.now()+30001),
    f.sign({...r,target:"/api/state"}),f.sign({...r,headers:{cookie:f.owner}}),f.sign({...r,method:"PATCH"})]){
    assert.equal((await f.envelope(invalid)).httpStatus,403);
  }
  const valid=await f.envelope(frame);
  assert.equal(valid.httpStatus,200);
  assert.equal((valid.json.body as {resource:string}).resource,resource);
  assert.equal((await f.envelope(frame)).httpStatus,403);
  for(const target of ["/api/state","/api/pair","/api/connections","/.peers/layout.json","/?pair=hello","/mcp?token=a","/authorize/../api/state","/mcp/","/mcp#other","/apps/a","//mcp","/","/token?code=test","/.well-known/%2e%2e/api/state"]) {
    assert.equal((await f.outside(target,{headers:{cookie:f.owner}})).status,404,target);
  }
  assert.equal((await f.outside("/mcp",{headers:{host:"evil.example"}})).status,421);
  assert.equal((await f.outside("/mcp",{headers:{origin:"https://unrelated.example"}})).status,403);
  assert.equal((await f.outside("/mcp",{body:"x".repeat(25000)})).status,413);
  assert.equal((await f.outside("/mcp",{headers:{cookie:f.owner}})).status,401);
  const challenge=await f.outside("/mcp",{body:"{}"});
  assert.match(String(challenge.headers["www-authenticate"]),/oauth-protected-resource\/mcp/);
  assert.equal(challenge.headers["cache-control"],"no-store");
  assert.equal(challenge.headers["set-cookie"],undefined);
  const metadata=await f.outside("/.well-known/oauth-authorization-server");
  assert.equal(metadata.data.issuer,origin);
  assert.equal(metadata.data.registration_endpoint,undefined);
  assert.ok(!metadata.data.token_endpoint_auth_methods_supported.includes("none"));
  assert.deepEqual(metadata.data.code_challenge_methods_supported,["S256"]);
  assert.equal((await f.outside("/.well-known/oauth-protected-resource")).data.resource,resource);
});

test("#34 known callback, service-specific consent, CSRF protection, code verifier and resource binding",async t=>{
  const f=await connector(t);
  for(const redirects of [[],["https://example.test"],[CALLBACKS.grok+"?other"],[CALLBACKS.claude,CALLBACKS.grok],["http://localhost:8787/callback"]]) {
    const r=await f.outside("/register",{headers:json,body:JSON.stringify({redirect_uris:redirects})});
    assert.equal(r.status,404);
  }
  const link=await f.issue("grok");
  const mismatch=await f.flow("claude");
  const denied=await mismatch.submit(link.code);
  assert.equal(denied.status,200);
  assert.ok(!denied.text.includes(link.code));
  assert.equal(denied.headers.location,undefined);
  const g=await f.flow("grok",link);
  assert.ok(g.consent.text.includes("Grok Bot"));
  assert.match(String(g.consent.headers["set-cookie"]),/HttpOnly; Path=\/; Secure; SameSite=Lax/);
  assert.match(String(g.consent.headers["content-security-policy"]),/frame-ancestors 'none'/);
  for (const override of [{resource:origin},{redirect_uri:CALLBACKS.claude},{state:""},{code_challenge_method:"plain"},{scope:"owner"}]) {
    const result=await f.outside("/authorize?"+encode({...g.params,...override}));
    assert.equal(result.status,400);
    assert.equal(result.headers.location,undefined);
  }
  assert.equal((await g.submit(link.code,"link",{cookie:"different=value"})).status,400);
  assert.equal((await g.submit(link.code,"link",{origin:"https://other.test"})).status,403);
  const different=await f.flow("grok");
  assert.equal((await different.submit(link.code)).headers.location,undefined);
  const authCode=await g.submit(link.code);
  assert.equal(authCode.status,303);
  assert.equal((await g.submit(link.code)).status,400);
  const url=new URL(authCode.headers.location as string);
  assert.equal(url.origin+url.pathname,CALLBACKS.grok);
  assert.equal(url.searchParams.get("state"),g.params.state);
  const another=await f.flow("grok");
  assert.equal((await another.submit(link.code)).headers.location,undefined);
  const code=url.searchParams.get("code")!;
  const exchange={resource,client_secret:link.client_secret,grant_type:"authorization_code",code,client_id:g.params.client_id,redirect_uri:CALLBACKS.grok,code_verifier:g.verifier};
  for (const override of [{resource:origin},{code_verifier:nonce()},{redirect_uri:CALLBACKS.claude},{client_id:another.params.client_id}]) {
    const denied=await f.exchange({...exchange,...override});
    assert.ok(denied.status>=400);
    assert.ok(!denied.text.includes(code));
  }
  const result=await f.exchange(exchange);
  assert.equal(result.status,200);
  assert.equal(result.data.token_type,"Bearer");
  assert.equal((await f.exchange(exchange)).status,400);
  const read=JSON.stringify(await f.list());
  for (const secret of [code,link.code,link.client_secret,g.verifier,result.data.refresh_token,result.data.access_token]) assert.ok(!read.includes(secret));
  const cancel=await (await f.flow("claude")).submit("","cancel");
  assert.equal(cancel.status,303);
  assert.equal(new URL(cancel.headers.location as string).searchParams.get("error"),"access_denied");
});

test("#34 access token, refresh rotation, replay revocation, audience and account isolation",async t=>{
  const f=await connector(t);
  const a=await f.connect("claude"), b=await f.connect("grok");
  const mcp=(token:string)=>f.rpc(token,"tools/list");
  for (const token of [a.refresh,a.request.code,nonce()]) assert.equal((await mcp(token)).status,401);
  for (const path of ["/api/state","/api/connections","/api/tasks"]) {
    assert.equal((await f.raw(path,{headers:auth(a.token)})).status,401);
  }
  assert.equal((await f.outside("/mcp",{headers:{...auth(a.token),...edge("grok")}})).status,401);
  assert.equal((await f.outside("/mcp",{headers:{...auth(a.token),"x-peers-edge-address":"203.0.113.25",
    "x-forwarded-for":"192.0.2.1","x-peers-service":"claude"}})).status,403);
  const r=await f.outside("/mcp",{headers:auth(a.token)});
  assert.equal(r.status,405);
  assert.equal(r.headers.allow,"POST");
  assert.equal((await f.outside("/mcp",{headers:auth(a.token),body:"{"})).data.error.code,-32700);
  assert.equal((await f.outside("/mcp",{headers:{...auth(a.token),accept:"text/plain"},body:"{}"})).status,406);
  assert.equal((await f.outside("/mcp",{headers:{...auth(a.token),...form},body:"{}"})).status,415);
  assert.equal((await mcp(a.token)).data.result.tools.length,4);
  assert.equal((await f.rpc(a.token,"tools/call",{name:"apply",arguments:{}})).data.error.code,-32602);
  f.clock.advance(900001);
  assert.equal((await mcp(a.token)).status,401);
  const args={client_id:a.request.client_id,client_secret:a.request.client_secret,grant_type:"refresh_token",refresh_token:a.refresh,resource};
  assert.equal((await f.exchange({...args,client_id:b.request.client_id})).status,401);
  assert.equal((await f.exchange({...args,client_id:b.request.client_id,client_secret:b.request.client_secret})).status,400);
  assert.equal((await f.exchange(args,edge("grok"))).status,401);
  const fresh=await f.exchange(args);
  assert.equal(fresh.status,200);
  assert.equal((await mcp(fresh.data.access_token)).status,200);
  assert.equal((await f.exchange(args)).status,400);
  assert.equal((await mcp(fresh.data.access_token)).status,401);
  assert.equal((await f.list()).connections.find((x:{id:string})=>x.id===a.id).state,"revoked");
  const other=await f.exchange({...args,client_id:b.request.client_id,client_secret:b.request.client_secret,refresh_token:b.refresh});
  assert.equal((await mcp(other.data.access_token)).status,200);
  assert.equal((await f.exchange({token:other.data.access_token,client_id:b.request.client_id,client_secret:b.request.client_secret},{},"/revoke")).status,200);
  assert.equal((await mcp(other.data.access_token)).status,401);
});

test("#34 confidential registration methods and expiring one-time consent",async t=>{
  const f=await connector(t);
  for (const method of ["client_secret_post","client_secret_basic"]) {
    const link=await f.issue("claude");
    const c=await f.flow("claude",link);
    const result=await c.submit(link.code);
    const code=new URL(result.headers.location as string).searchParams.get("code")!;
    const {redirect_uri,client_id}=c.params;
    const args={client_id,code,code_verifier:c.verifier,grant_type:"authorization_code",redirect_uri};
    assert.ok((await f.exchange(args)).status>=400);
    const exchange=method==="client_secret_post" ? await f.exchange({...args,client_secret:c.client_secret!})
      : await f.exchange(args,{authorization:"Basic "+Buffer.from(client_id+":"+c.client_secret).toString("base64")});
    assert.equal(exchange.status,200);
  }
  const old=await f.issue("grok");
  const early=await f.flow("grok");
  f.clock.advance(601_000);
  assert.equal((await early.submit(old.code)).status,400);
  assert.equal((await (await f.flow("grok")).submit(old.code)).headers.location,undefined);
  assert.equal((await f.list()).connections.find((x:{id:string})=>x.id===old.id).state,"expired");
});

test("#34 provider networks are disjoint, explicit and never inferred from forwarding headers",()=>{
  const check=providerLookup(networks);
  assert.equal(check("192.0.2.1"),"claude");
  assert.equal(check("198.51.100.255"),"grok");
  for (const value of ["192.0.2.10","192.0.2.1, 192.0.2.1","198.51.101.0","::ffff:192.0.2.1",""]) assert.equal(check(value),undefined);
  for (const grok of [[],[""],["192.0.2.0/24"],["0.0.0.0/0"],["10.0.0.1/32"],["203.0.113.1/24"],["192.168.0.0/24"],["127.0.0.1/32"]]) {
    assert.throws(()=>providerLookup({...networks,grok}));
  }
});
