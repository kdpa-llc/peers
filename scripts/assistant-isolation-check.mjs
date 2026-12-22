/** Run the installed CLIs, an empty exchange and both Unix sockets in a
 * disposable directory. No real issuer, accounts or outside network requests. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const pkg = resolve(process.argv[2] ?? join(import.meta.dirname,".."));
const work = mkdtempSync(join(tmpdir(),"pe-"));
const cli = join(pkg,"bin/peers.js");
const relay = join(pkg,"dist/vault/assistant-relay.js");
const file = name=>join(work,name);
const key=file("key"), policy=file("networks"), state=file("state"), root=file("vault");
const bridge=file("exchange.sock"),edge=file("edge.sock");
const config=join(state,"assistant-bridge.json");
const host="relay.example.test", origin="https://"+host;
const env={HOME:work,PATH:process.env.PATH,LANG:"C",PEERS_ROOMS_DEFAULT:"1"};
const args=[cli,"serve",root,"--assistant-exchange","--scripted","--state-dir",state,"--exchange-socket",bridge,"--port","0"];
const relayArgs=[relay,"serve",origin,key,bridge,edge,policy];
const processes=new Set();
function run(argv,ok=true) {
  const res=spawnSync(process.execPath,argv,{env,encoding:"utf8",timeout:30_000});
  if (res.error) throw res.error;
  assert.equal(res.status===0,ok,"Expected CLI exit status for "+argv[1]);
  assert.ok(!res.stdout.includes("?pair="),"no pairing link in service output");
  return res.stdout;
}
async function start(argv,socket) {
  const child=spawn(process.execPath,argv,{env,stdio:["ignore","pipe","pipe"]});
  let log="";
  for (const stream of [child.stdout,child.stderr]) stream.on("data",bytes=>{ log+=bytes; });
  const closed=once(child,"close");
  const stop=async()=>{
    if (!processes.delete(stop)) return;
    if (child.exitCode===null) child.kill("SIGTERM");
    const limit=setTimeout(()=>child.kill("SIGKILL"),10_000);
    try { await closed; } finally { clearTimeout(limit); }
    assert.ok(!log.includes("?pair=") && !log.includes("PRIVATE KEY"),"no credentials in service output");
  };
  processes.add(stop);
  const deadline=Date.now()+35_000;
  while (!existsSync(socket) && child.exitCode===null && Date.now()<deadline) await delay(50);
  assert.ok(existsSync(socket) && child.exitCode===null,"expected a private "+argv[1]+" socket");
  assert.equal(statSync(socket).mode & 0o777,0o660);
  return stop;
}
async function get(socketPath,path,headers={}) {
  return new Promise((resolve,reject)=>{
    const req=request({method:"GET",socketPath,path,headers:{host,...headers},agent:false,signal:AbortSignal.timeout(10_000)},res=>{
      const chunks=[];
      res.on("data",b=>chunks.push(b));
      res.on("error",reject);
      res.on("end",()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString("utf8"),headers:res.headers}));
    });
    req.on("error",reject);
    req.end();
  });
}

try {
  for (const dir of [root,state]) mkdirSync(dir,{mode:0o700});
  // Exercise an installation reached through an OS or package symlink.
  const linked=file("release");
  symlinkSync(pkg,linked,"dir");
  const publicConfig=run([join(linked,"dist/vault/assistant-relay.js"),"init",origin,key]);
  assert.equal(statSync(key).mode & 0o777,0o600);
  assert.equal(publicConfig,run([relay,"public",origin,key]));
  run([relay,"init",origin,key],false);
  assert.equal(JSON.parse(publicConfig).origin,origin);
  writeFileSync(config,publicConfig,{mode:0o600});
  writeFileSync(policy,JSON.stringify({claude:["192.0.2.1/32"],grok:["198.51.100.2/32"]}),{mode:0o600});
  run([...args,"--host","0.0.0.0"],false);
  run(args.filter(arg=>arg!=="--scripted"),false);
  const existing=join(root,"Preexisting.md");
  writeFileSync(existing,"Never convert this folder.");
  run(args,false);
  assert.equal(readFileSync(existing,"utf8"),"Never convert this folder.");
  rmSync(existing);
  const stopExchange=await start(args,bridge);
  assert.equal((await get(bridge,"/api/state")).status,404);
  chmodSync(policy,0o644);
  run(relayArgs,false);
  chmodSync(policy,0o600);
  const stopRelay=await start(relayArgs,edge);
  const metadata=await get(edge,"/.well-known/oauth-authorization-server");
  assert.equal(metadata.status,200);
  assert.equal(JSON.parse(metadata.body).issuer,origin);
  assert.equal(metadata.headers["cache-control"],"no-store");
  assert.equal((await get(edge,"/api/state")).status,404);
  assert.equal((await get(edge,"/api/pair")).status,404);
  assert.equal((await get(edge,"/mcp",{"x-forwarded-for":"192.0.2.1"})).status,403);
  const peer={"x-peers-edge-address":"192.0.2.1"};
  assert.equal((await get(edge,"/mcp",peer)).status,401);
  rmSync(config);
  assert.equal((await get(edge,"/mcp",peer)).status,503);
  writeFileSync(config,publicConfig,{mode:0o600});
  assert.equal((await get(edge,"/mcp",peer)).status,503);
  await stopExchange();
  assert.equal((await get(edge,"/mcp",peer)).status,503);
  const stopAgain=await start(args,bridge);
  assert.equal((await get(edge,"/mcp",peer)).status,401);
  await stopRelay();
  await stopAgain();
  console.log("PASS packaged exchange, separate sockets, no start-up pairing, provider boundary, shutdown and restart");
} finally {
  try { for (const stop of processes) await stop(); }
  finally { rmSync(work,{recursive:true,force:true}); }
}
