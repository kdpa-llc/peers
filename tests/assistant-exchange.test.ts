import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VaultApp } from "../src/vault/app.ts";
import { prepareExchange } from "../src/vault/assistant-exchange.ts";
import { updateUserRow } from "../src/vault/state.ts";
import { connector, origin, resource } from "./assistant-fixture.ts";
import { makeVault } from "./helpers.ts";

const config = (site = origin) => JSON.stringify({
  origin:site,public_key:generateKeyPairSync("ed25519").publicKey.export({format:"der",type:"spki"}).toString("base64"),
});

test("#34 only a new, dedicated pair of private folders can become an exchange",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"peers-exchange-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const root=join(dir,"exchange"),state=join(dir,"state");
  for (const path of [root,state]) mkdirSync(path,{mode:0o700});
  const existing = join(root,"Existing.org");
  writeFileSync(existing,"* Private");
  assert.throws(()=>prepareExchange(root,state),/new empty/);
  assert.deepEqual(readdirSync(root),["Existing.org"]);
  unlinkSync(existing);
  writeFileSync(join(state,"old"),"existing");
  assert.throws(()=>prepareExchange(root,state),/fresh private/);
  unlinkSync(join(state,"old"));
  assert.throws(()=>prepareExchange(root,root),/outside/);
  await assert.rejects(VaultApp.open({root,stateDir:state,assistantExchange:true,engine:"t3"}),/scripted/);
  assert.deepEqual(readdirSync(root),[]);
  prepareExchange(root,state);
  writeFileSync(join(root,"Approved.md"),"# A copy");
  prepareExchange(root,state);
  const other=join(dir,"other");
  renameSync(root,other);
  assert.throws(()=>prepareExchange(other,state),/original/);
  mkdirSync(root,{mode:0o700});
  assert.throws(()=>prepareExchange(root,state),/original/);
});

test("#34 #35 ordinary server ignores valid relay config and permits a private inspection only",async t=>{
  const f=await makeVault();
  const path="Inbox/Clip.md";
  t.after(()=>f.close());
  writeFileSync(join(f.state,"assistant-bridge.json"),config(),{mode:0o600});
  // Even a scripted server is an ordinary vault without explicit provisioning.
  const app=await VaultApp.open({root:f.root,stateDir:f.state,engine:"demo",watcher:false});
  try {
    const api=app.assistants,owner=app.primaryOwnerId;
    assert.equal(api.bridge,undefined);
    assert.equal(api.list(owner).endpoint,null);
    const bytes=readFileSync(join(f.root,path));
    const inspect=()=>api.admin(owner,"inspect",{path,heading:1},()=>{});
    assert.deepEqual(Object.keys(inspect()).sort(),["end","heading","headings","path","start","text"]);
    assert.throws(()=>api.admin(owner,"link",{client:"grok",label:"Test",days:1,limit:5},()=>{}),/not configured/);
    assert.throws(()=>api.admin(owner,"inspect",{path,changes:true},()=>{}));
    const member=app.createUser("Reader","member");
    assert.throws(()=>api.admin(member.id,"inspect",{path},()=>{}));
    for (const table of ["connections","shares","clients","oauth","audit","proposals"]) {
      assert.equal(app.db.prepare("SELECT COUNT(*) n FROM assistant_"+table).get()!.n,0);
    }
    assert.deepEqual(readFileSync(join(f.root,path)),bytes);
  } finally { await app.stop(); }
});

for (const action of ["remove","rotate","different origin"] as const) {
  test("#34 "+action+" while running invalidates trust and old credentials, even if restored",async t=>{
    const f=await connector(t),c=await f.connect("claude");
    await f.share(c.id,"Inbox/Clip.md");
    const p=join(f.state,"assistant-bridge.json"),prior=readFileSync(p,"utf8");
    if (action==="remove") unlinkSync(p);
    else if (action==="rotate") writeFileSync(p,config());
    else writeFileSync(p,JSON.stringify({...JSON.parse(prior),origin:"https://other.example.test"}));
    assert.notEqual((await f.rpc(c.token,"tools/list")).status,200);
    writeFileSync(p,prior,{mode:0o600});
    assert.notEqual((await f.rpc(c.token,"tools/list")).status,200);
    const list=await f.list();
    assert.equal(list.endpoint,null);
    assert.equal(list.connections[0].state,"revoked");
    assert.deepEqual(list.connections[0].shares,[]);
    assert.equal(f.app.db.prepare("SELECT COUNT(*) n FROM assistant_oauth").get()?.n,0);
  });
}

test("#35 CLI disable and re-enable cannot revive pending or active connection credentials",async t=>{
  const f=await connector(t);
  f.app.createUser("Backup","owner");
  const owner=f.app.primaryOwnerId;
  const a=await f.connect("grok");
  const b=await f.issue("claude");
  await f.share(a.id,"Inbox/Clip.md");
  updateUserRow(f.app.db,owner,{disabled_at:f.clock.now().toISOString()});
  updateUserRow(f.app.db,owner,{disabled_at:null});
  for (const id of [a.id,b.id]) assert.equal(f.app.assistants.store.byId(id)?.state,"revoked");
  assert.equal((await f.rpc(a.token,"tools/list")).status,401);
  const refresh=await f.exchange({grant_type:"refresh_token",refresh_token:a.refresh,resource,
    client_id:a.request.client_id,client_secret:a.request.client_secret});
  assert.equal(refresh.status,401);
  assert.deepEqual(f.app.assistants.store.shares(a.id),[]);
});

test("#35 renew extends the current refresh token only while the grant is valid",async t=>{
  const f=await connector(t);
  const a=await f.connect("claude");
  f.clock.advance(6*86_400_000);
  await f.admin("renew",{id:a.id,days:7,limit:35});
  f.clock.advance(2*86_400_000);
  const refresh=await f.exchange({grant_type:"refresh_token",refresh_token:a.refresh,resource,
    client_id:a.request.client_id,client_secret:a.request.client_secret});
  assert.equal(refresh.status,200);
  f.clock.advance(5*86_400_000);
  assert.notEqual((await f.op("renew",{id:a.id,days:7,limit:35})).status,200);
  assert.equal((await f.rpc(refresh.data.access_token,"tools/list")).status,401);
});

test("#34 the consent page and private Peers can never share a host, even on a different port",async t=>{
  const f=await connector(t),c=await f.connect("grok");
  f.app.updateSettings({origin:"https://admin.example.test"});
  assert.equal((await f.rpc(c.token,"tools/list")).status,200);
  f.app.updateSettings({origin:origin+":4788"});
  assert.equal((await f.rpc(c.token,"tools/list")).status,503);
  f.app.updateSettings({origin:"https://admin.example.test"});
  assert.equal((await f.list()).endpoint,null);
  assert.equal((await f.list()).connections[0].state,"revoked");
});
