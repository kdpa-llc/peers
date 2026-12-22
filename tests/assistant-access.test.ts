import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { linkSync, readFileSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { connector, nonce } from "./assistant-fixture.ts";

const path = "Projects/Alpha/Release.org";
const note = "Inbox/Clip.md";
const text = [
  "#+TITLE: Local roadmap",
  "* Private preparation",
  "Early dates are private",
  "* Checklist",
  "Release policies [[file:Private.org][Confidential link]]",
  "** TODO Update guide",
  "SCHEDULED: <2026-12-18 Fri> DEADLINE: <2026-12-23 Wed>",
  ":PROPERTIES:",":TID: T991",":END:",
  "- [ ] Review intro",
  "* Excluded",
  "- [ ] Confirm private budget","",
].join("\r\n");
type Fixture = Awaited<ReturnType<typeof connector>>;
const read = (f:Fixture,p=path)=>readFileSync(join(f.root,p),"utf8");
const spaces = async (f:Fixture,token:string)=>(await f.tool(token,"peers_list_spaces")).spaces;
const tasks = async (f:Fixture,token:string)=>(await f.tool(token,"peers_list_tasks")).items;
const status = async (f:Fixture,token:string,id:string)=>(await f.tool(token,"peers_proposal_status",{proposal_id:id})).state;
const capture = (s:{space_id:string;revision:string},request_id=nonce())=>({
  space_id:s.space_id,revision:s.revision,text:"Confirm print quantity",kind:"task",request_id,reason:"The printer needs a count",
});
const propose = async (f:Fixture,token:string)=> {
  const data=capture((await spaces(f,token))[0]);
  return (await f.tool(token,"peers_propose_capture",data)).proposal_id as string;
};
const open = async (f:Fixture,p=note)=>{
  const a=await f.connect("grok");
  await f.share(a.id,p,{capture:true,changes:true});
  return a;
};

test("#33 and #35 only a paired owner can share a preview. Two accounts have distinct scopes and references",async t=>{
  const f=await connector(t,{[path]:text});
  const member=await f.pair(f.app.createUser("Member","member").id);
  const second=await f.pair(f.app.createUser("Second","owner").id);
  assert.equal((await f.get("/api/state")).data.vault.connections,true);
  assert.equal((await f.get("/api/state",member)).data.vault.connections,undefined);
  assert.equal((await f.get("/api/connections",member)).status,403);
  for (const action of ["inspect","link","share","preview","review","apply","undo","disconnect_all"]) {
    assert.equal((await f.op(action,{},member)).status,403);
    assert.equal((await f.op(action,{},"")).status,401);
  }
  const a=await f.connect("grok"), b=await f.connect("claude");
  assert.deepEqual((await f.list(second)).connections,[]);
  assert.equal((await f.op("preview",{id:a.id,path},second)).status,404);
  assert.equal((await f.op("pause",{id:a.id},second)).status,404);
  assert.deepEqual(await spaces(f,a.token),[]);
  assert.deepEqual(await tasks(f,b.token),[]);
  for (const method of ["peers_list_spaces","peers_list_tasks"]) {
    assert.ok(!("time_zone" in await f.tool(a.token,method)));
  }
  assert.ok((await f.list()).connections.every((x:{last_read?:number})=>!x.last_read));
  const before=f.app.files.unseen(90,f.app.primaryOwnerId);
  const view=await f.preview(a.id,path,4);
  assert.equal(view.start,4);
  assert.ok(view.text.includes("Release policies"));
  assert.equal(view.tasks.length,2);
  assert.equal(view.writable,true);
  const args={id:a.id,path,heading:4,label:"Launch",capture:false,changes:false,version:view.version};
  for(const mismatch of [{id:b.id},{heading:2},{heading:undefined},{path:note}]) {
    assert.ok((await f.op("share",{...args,...mismatch})).status>=400);
  }
  await f.admin("share",args);
  assert.equal((await f.op("share",args)).status,409);
  const [doc]=await spaces(f,a.token);
  assert.equal(doc.label,"Launch");
  assert.deepEqual(await spaces(f,b.token),[]);
  const page=await f.tool(a.token,"peers_read",{space_id:doc.space_id});
  assert.ok(JSON.stringify(page).includes("Update guide"));
  assert.equal(page.start,1);
  assert.deepEqual(page.items.map((i:{line:number})=>i.line),Array.from({length:page.end},(_,i)=>i+1));
  assert.ok(!("time_zone" in await f.tool(a.token,"peers_list_tasks")));
  const sharedGuideLine=page.items.find((i:{text:string})=>i.text.includes("Update guide")).line;
  assert.equal((await tasks(f,a.token))[0].line,sharedGuideLine);
  assert.equal((await f.tool(a.token,"peers_search",{query:"guide"})).items[0].line,sharedGuideLine);
  assert.ok(!/Private|Confidential|T991|budget|Alpha|Local roadmap/i.test(JSON.stringify([page,doc,await tasks(f,a.token)])));
  assert.equal((await f.tool(a.token,"peers_search",{query:"private"})).total,0);
  assert.ok((await f.tool(a.token,"peers_search",{query:"guide"})).total>0);
  assert.equal((await f.rpc(a.token,"tools/call",{name:"peers_propose_capture",arguments:capture(doc)})).data.error.code,-32602);
  await f.tool(b.token,"peers_read",{space_id:doc.space_id},true);
  await f.share(b.id,path,{changes:true,heading:4});
  const [other]=await spaces(f,b.token);
  assert.notEqual(other.space_id,doc.space_id);
  assert.notEqual(other.revision,doc.revision);
  const [taskA]=await tasks(f,a.token),[taskB]=await tasks(f,b.token);
  assert.notEqual(taskA.task_ref,taskB.task_ref);
  await f.tool(b.token,"peers_propose_task_change",{task_ref:taskA.task_ref,revision:other.revision,request_id:nonce(),operation:"done"},true);
  assert.equal(read(f),text);
  assert.deepEqual(f.app.files.unseen(90,f.app.primaryOwnerId),before);
  assert.equal(f.app.conversations.all().length,0);
});

test("#35 capture, owner rewrite, two-way isolation, exact replay, receipts and guarded Undo",async t=>{
  const f=await connector(t,{[path]:text});
  const a=await f.connect("grok"), b=await f.connect("claude");
  await f.share(a.id,path,{heading:4,capture:true});
  await f.share(b.id,path,{heading:4,capture:true});
  const [space]=await spaces(f,a.token);
  const draft=capture(space);
  const result=await f.tool(a.token,"peers_propose_capture",draft);
  const id=result.proposal_id;
  assert.equal(result.state,"pending");
  assert.equal((await f.tool(a.token,"peers_propose_capture",draft)).proposal_id,id);
  await f.tool(a.token,"peers_propose_capture",{...draft,text:"Different"},true);
  await f.tool(a.token,"peers_propose_capture",{...draft,request_id:nonce()},true);
  assert.equal((await f.list()).proposals.length,1);
  assert.deepEqual((await f.get("/api/today?rooms=1")).data.connection_reviews.map((p:any)=>p.id),[id]);
  assert.equal((await f.get("/api/today")).data.connection_reviews,undefined);
  assert.equal((await f.get("/api/today?rooms=1")).data.connection_reviews[0].reason,undefined);
  await f.tool(b.token,"peers_proposal_status",{proposal_id:id},true);
  const review=await f.admin("review",{id});
  assert.ok(review.after.includes(draft.text));
  assert.equal(review.proposal.reason,draft.reason);
  assert.equal(review.affected.length,2);
  const edit="Check flyer quantity";
  const updated=await f.admin("review",{id,edit});
  assert.ok(updated.after.includes(edit));
  assert.equal((await f.op("apply",{id,review:review.review})).status,409);
  assert.equal((await f.op("apply",{id,review:updated.review})).status,409);
  assert.equal(read(f),text);
  const approve={id,review:updated.review,edit};
  await f.admin("apply",approve);
  await f.admin("apply",approve);
  assert.equal((await f.op("apply",{...approve,edit:"Different owner edit"})).status,409);
  assert.equal((await f.op("apply",{...approve,review:review.review})).status,409);
  const closed=f.app.db.prepare("SELECT summary,payload FROM assistant_proposals WHERE id=?").get(id)!;
  assert.equal(closed.payload,null);
  assert.ok(!String(closed.summary).includes(draft.text));
  const saved=read(f);
  assert.equal(saved.split(edit).length,2);
  assert.ok(saved.indexOf(edit)<saved.indexOf("** TODO Update guide"));
  assert.ok(saved.includes("\r\n"));
  assert.ok(!saved.replace(/\r\n/g,"").includes("\n"));
  assert.ok(!saved.includes(draft.text));
  const receipt=await f.tool(a.token,"peers_proposal_status",{proposal_id:id});
  assert.equal(receipt.state,"saved");
  assert.equal(receipt.edited,true);
  assert.ok(!JSON.stringify(receipt).includes(edit));
  assert.deepEqual(await spaces(f,a.token),[]);
  assert.deepEqual(await spaces(f,b.token),[]);
  assert.equal((await f.list()).proposals[0].can_undo,true);
  await f.admin("undo",{id});
  await f.admin("undo",{id});
  assert.equal(await status(f,a.token,id),"reverted");
  assert.equal(read(f),text);
  assert.deepEqual(await spaces(f,b.token),[]);
  assert.equal(f.app.conversations.all().length,0);
});

test("#33 and #35 concurrent suggestions use the reviewed revision, preserve deadlines and refuse Undo over a later edit",async t=>{
  const f=await connector(t,{[path]:text});
  const a=await f.connect("grok"),b=await f.connect("claude");
  for (const c of [a,b]) await f.share(c.id,path,{heading:4,changes:true});
  const [ta]=await tasks(f,a.token),[tb]=await tasks(f,b.token);
  assert.equal(ta.scheduled,"2026-12-18");
  const schedule={revision:ta.revision,task_ref:ta.task_ref,request_id:nonce(),operation:"reschedule",field:"scheduled",
    time_zone:f.app.settings.tz,date:"2026-12-21"};
  const change="peers_propose_task_change";
  await f.tool(a.token,change,{...schedule,time_zone:"Wrong/Zone"},true);
  const id=(await f.tool(a.token,change,schedule)).proposal_id;
  const first=await f.admin("review",{id});
  const done=(await f.tool(b.token,change,{revision:tb.revision,task_ref:tb.task_ref,request_id:nonce(),operation:"done"})).proposal_id;
  assert.equal((await f.op("apply",{id,review:first.review})).status,409);
  const one=await f.admin("review",{id}),two=await f.admin("review",{id:done});
  assert.deepEqual(one.competing.map((p:any)=>p.id),[done]);
  assert.equal(read(f),text);
  await f.admin("apply",{id,review:one.review});
  assert.equal((await f.op("apply",{id:done,review:two.review})).status,409);
  assert.equal(await status(f,b.token,done),"outdated");
  const changed=text.replace("2026-12-18 Fri","2026-12-21 Mon");
  assert.equal(read(f),changed);
  f.write(path,changed+"Later edit\r\n");
  assert.equal((await f.op("undo",{id})).status,409);
  assert.equal(read(f),changed+"Later edit\r\n");
  assert.equal(f.app.conversations.all().length,0);
});

test("#33 every read checks source identity, grants and current disk policy even before the watcher fires",async t=>{
  const f=await connector(t,{[path]:text});
  const a=await open(f);
  for(const forbidden of [".peers/layout.json","../outside.org","/etc/local.md","Inbox/AGENTS.md","Blank.txt","Inbox/Credentials.md"]) {
    assert.ok((await f.op("preview",{id:a.id,path:forbidden})).status>=400);
  }
  const original=read(f,note);
  const prior=(await spaces(f,a.token))[0];
  const p=await f.preview(a.id,note);
  renameSync(join(f.root,note),join(f.root,"Inbox/Older.md"));
  f.write(note,original);
  assert.equal((await f.op("share",{id:a.id,path:note,version:p.version,label:"Clip",capture:false,changes:false})).status,409);
  await f.tool(a.token,"peers_read",{space_id:prior.space_id},true);
  assert.equal((await f.list()).connections[0].shares[0].state,"outdated");
  unlinkSync(join(f.root,note));
  symlinkSync(join(f.root,"Inbox/Older.md"),join(f.root,note));
  assert.ok((await f.op("preview",{id:a.id,path:note})).status>=400);
  unlinkSync(join(f.root,note));
  linkSync(join(f.root,"Inbox/Older.md"),join(f.root,note));
  assert.ok((await f.op("preview",{id:a.id,path:note})).status>=400);
  unlinkSync(join(f.root,note));
  f.write(note,"# Clip\n\npassword = dummy\n");
  assert.ok((await f.op("preview",{id:a.id,path:note})).status>=400);
  f.write(note,original);
  await f.share(a.id,note);
  const layout=".peers/layout.json";
  const old=read(f,layout);
  const data=JSON.parse(old);
  f.write(layout,JSON.stringify({...data,hidden:[...data.hidden??[],note]}));
  assert.deepEqual(await spaces(f,a.token),[]);
  assert.equal((await f.tool(a.token,"peers_search",{query:"clipped"})).total,0);
  f.write(layout,old);
  assert.deepEqual(await spaces(f,a.token),[]);
});

test("#35 pause cancels drafts, resume never revives them, expiry and demotion revoke access",async t=>{
  const f=await connector(t);
  const a=await open(f);
  const id=await propose(f,a.token);
  const review=(await f.admin("review",{id})).review;
  const original=read(f,note);
  await f.admin("pause",{id:a.id});
  assert.equal((await f.rpc(a.token,"tools/list")).status,401);
  assert.deepEqual((await f.list()).connections[0].shares,[]);
  await f.admin("resume",{id:a.id});
  assert.equal((await f.rpc(a.token,"tools/list")).status,401);
  const resumed = await f.exchange({client_id:a.request.client_id,client_secret:a.request.client_secret,refresh_token:a.refresh,grant_type:"refresh_token"});
  assert.equal(resumed.status,200);
  a.token=resumed.data.access_token;
  a.refresh=resumed.data.refresh_token;
  assert.deepEqual(await spaces(f,a.token),[]);
  assert.equal(await status(f,a.token,id),"cancelled");
  assert.equal((await f.op("apply",{id,review})).status,409);
  assert.equal(read(f,note),original);
  await f.share(a.id,note,{capture:true});
  const next=await propose(f,a.token);
  await f.admin("decline",{id:next});
  assert.equal(await status(f,a.token,next),"declined");
  assert.equal((await f.op("review",{id:next})).status,409);
  await f.admin("renew",{id:a.id,days:2,limit:10});
  const extra=f.app.createUser("Another","owner");
  const cookie=await f.pair(extra.id);
  const b=await f.connect("claude",cookie);
  assert.equal((await f.op("revoke",{id:b.id})).status,404);
  f.app.updateUser(extra.id,{role:"member"});
  assert.equal((await f.rpc(b.token,"tools/list")).status,401);
  f.app.updateUser(extra.id,{role:"owner"});
  assert.equal((await f.rpc(b.token,"tools/list")).status,401);
  assert.equal((await f.list(cookie)).connections[0].state,"revoked");
  assert.equal((await f.rpc(a.token,"tools/list")).status,200);
  f.clock.advance(2*86_400_000);
  assert.equal((await f.list()).connections[0].state,"expired");
  assert.ok((await f.exchange({client_id:a.request.client_id,client_secret:a.request.client_secret,refresh_token:a.refresh,grant_type:"refresh_token"})).status>=400);
  assert.equal(read(f,note),original);
});

test("#35 a tool budget bounds failures too. Pagination cannot cross accounts, query changes or new shares",async t=>{
  const f=await connector(t,{[note]:"# Clip\n"+Array.from({length:30},(_,i)=>"- [ ] Item "+(i+1)).join("\n")+"\n"});
  const a=await f.connect("claude",f.owner,5),b=await f.connect("grok");
  for(const c of [a,b]) await f.share(c.id,note);
  const first=await f.tool(a.token,"peers_search",{query:"item"});
  assert.equal(first.total,30);
  assert.ok(first.next_cursor);
  const second=await f.tool(a.token,"peers_search",{query:"item",cursor:first.next_cursor});
  assert.equal(first.items.length+second.items.length,30);
  assert.ok(!second.next_cursor);
  for (const token of [a.token,b.token]) await f.tool(token,"peers_search",{query:"Item 1",cursor:first.next_cursor},true);
  await f.tool(b.token,"peers_search",{query:"item",cursor:first.next_cursor},true);
  await f.tool(a.token,"peers_read",{space_id:nonce()},true);
  await f.tool(a.token,"peers_list_tasks");
  await f.tool(a.token,"peers_list_tasks",{},true);
  const report=(await f.list()).connections.find((x:any)=>x.id===a.id);
  assert.equal(report.used,5);
  assert.equal(report.last_read,f.now());
  const cursor=(await f.tool(b.token,"peers_list_tasks")).next_cursor;
  await f.share(b.id,note);
  await f.tool(b.token,"peers_list_tasks",{cursor},true);
  await f.admin("disconnect_all",{});
  for(const c of [a,b]) assert.equal((await f.rpc(c.token,"tools/list")).status,401);
});

test("#35 a new file trigger blocks writes even before reload. Visiting a preview cannot start an agent",async t=>{
  const f=await connector(t);
  const a=await open(f);
  const id=await propose(f,a.token);
  const {review}=await f.admin("review",{id});
  const bot=f.app.registry.vaultBot();
  const def=".peers/agents/"+bot.def.id+".json";
  const current=JSON.parse(read(f,def));
  const watch={id:"on-clip",path:note,kind:"file_change",prompt:"Check note",enabled:true};
  f.write(def,JSON.stringify({...current,triggers:[watch]}));
  const original=read(f,note);
  assert.equal((await f.op("apply",{id,review})).status,409);
  assert.equal((await f.preview(a.id,note)).writable,false);
  assert.equal(read(f,note),original);
  assert.equal(f.app.conversations.all().length,0);
});

test("#35 release at most once after a lost reply. Recovery needs journal evidence and never rewrites user text",async t=>{
  const f=await connector(t);
  const a=await open(f);
  const id=await propose(f,a.token);
  const {review}=await f.admin("review",{id});
  const approval={id,review};
  const [r1,r2]=await Promise.all([f.op("apply",approval),f.op("apply",approval)]);
  assert.deepEqual([r1.status,r2.status],[200,200]);
  const original=read(f,note);
  assert.equal(original.split("Confirm print quantity").length,2);
  f.app.db.prepare("UPDATE assistant_proposals SET state='applying' WHERE id=?").run(id);
  f.app.assistants.proposals.recoverAll();
  assert.equal(await status(f,a.token,id),"saved");
  assert.equal(read(f,note),original);
  assert.ok((await f.op("undo",{id:"outside."+id})).status>=400);
  await f.share(a.id,note,{capture:true});
  const [space]=await spaces(f,a.token);
  const waiting=await f.tool(a.token,"peers_propose_capture",{...capture(space),text:"Fresh suggestion"});
  f.app.db.prepare("UPDATE assistant_proposals SET state='applying' WHERE id=?").run(waiting.proposal_id);
  f.app.assistants.proposals.recoverAll();
  assert.equal(await status(f,a.token,waiting.proposal_id),"uncertain");
  assert.equal(read(f,note),original);
  assert.deepEqual(await spaces(f,a.token),[]);
});

test("#35 a known refusal before publication keeps Undo's original receipt and never claims a write",async t=>{
  const f=await connector(t);
  const a=await open(f);
  const store=f.app.assistants;
  const denied=(op:"apply"|"undo",body:Record<string,string>)=>{
    let checks=0;
    assert.throws(()=>store.admin(f.app.primaryOwnerId,op,body,()=>{
      if (++checks===4) throw new Error("The device was just revoked.");
    }));
    assert.equal(checks,4);
  };
  const original=read(f,note);
  const id=await propose(f,a.token);
  const {review}=await f.admin("review",{id});
  denied("apply",{id,review});
  assert.equal(read(f,note),original);
  assert.equal(await status(f,a.token,id),"outdated");
  const next=await propose(f,a.token);
  await f.admin("apply",{id:next,review:(await f.admin("review",{id:next})).review});
  const saved=read(f,note);
  assert.notEqual(original,saved);
  denied("undo",{id:next});
  assert.equal(await status(f,a.token,next),"saved");
  assert.equal(read(f,note),saved);
  await f.admin("undo",{id:next});
  assert.equal(read(f,note),original);
});

test("#35 undo a section edit without interpreting unrelated material as shareable text",async t=>{
  const data=text+"* Local only\r\n"+("Ordinary prose that is only for a different section.\r\n".repeat(1500));
  const f=await connector(t,{[path]:data});
  const a=await f.connect("grok");
  assert.ok((await f.op("preview",{id:a.id,path})).status>=400);
  await f.share(a.id,path,{heading:4,capture:true});
  const id=await propose(f,a.token);
  await f.admin("apply",{id,review:(await f.admin("review",{id})).review});
  assert.notEqual(read(f),data);
  await f.admin("undo",{id});
  assert.equal(read(f),data);
});

test("#35 crossing midnight in the vault needs another review",async t=>{
  const f=await connector(t);
  f.app.updateSettings({tz:"UTC"});
  const a=await open(f);
  const id=await propose(f,a.token);
  const before=read(f,note);
  f.clock.advance(119*60_000);
  const {review}=await f.admin("review",{id});
  f.clock.advance(2*60_000);
  assert.equal((await f.op("apply",{id,review})).status,409);
  assert.equal(read(f,note),before);
  await f.admin("apply",{id,review:(await f.admin("review",{id})).review});
  assert.notEqual(read(f,note),before);
});

test("#33 a temporary layout restriction cancels grants and proposals without waiting for a remote read",async t=>{
  const f=await connector(t), a=await open(f);
  const id=await propose(f,a.token);
  const review=await f.admin("review",{id});
  const layout=JSON.parse(read(f,".peers/layout.json"));
  const original=read(f,note);
  f.app.updateLayout({...layout,hidden:[...layout.hidden??[],note]});
  f.app.updateLayout(layout);
  assert.deepEqual(await spaces(f,a.token),[]);
  assert.equal((await f.list()).connections[0].shares[0].state,"outdated");
  assert.equal(await status(f,a.token,id),"outdated");
  assert.equal((await f.op("apply",{id,review:review.review})).status,409);
  assert.equal(read(f,note),original);
});

test("#35 an additional owner's grant changes the approval but does not disclose the other account",async t=>{
  const f=await connector(t),a=await open(f);
  const id=await propose(f,a.token);
  const initial=await f.admin("review",{id});
  const owner2=await f.pair(f.app.createUser("Other owner","owner").id);
  const b=await f.connect("claude",owner2);
  const {version}=await f.admin("preview",{id:b.id,path:note},owner2);
  await f.admin("share",{id:b.id,version,path:note,label:"Other personal category",capture:false,changes:false},owner2);
  assert.equal((await f.op("apply",{id,review:initial.review})).status,409);
  const next=await f.admin("review",{id});
  assert.ok(next.affected.includes("1 other owner’s connection"));
  for (const withheld of [b.id,"Other personal category","Fixture claude","Other owner"]) {
    assert.ok(!JSON.stringify(next).includes(withheld));
  }
  assert.equal((await f.op("review",{id},owner2)).status,404);
  assert.equal((await f.list(owner2)).proposals.length,0);
  await f.admin("apply",{id,review:next.review});
  assert.deepEqual(await spaces(f,b.token),[]);
  assert.equal((await f.list(owner2)).connections[0].shares[0].state,"outdated");
});
