/** The data plane. Never call Peers search, page open, task list, bot, or app APIs here. */
import { randomBytes } from "node:crypto";
import { AssistantToolError } from "./assistant-rpc.ts";
import type { AssistantEdit } from "./assistant-content.ts";
import { AssistantShares, mac, same, type Selection } from "./assistant-shares.ts";
import { AssistantStore, type Connection } from "./assistant-store.ts";
import type { AssistantProposals } from "./assistant-proposals.ts";
import { Conflict } from "./http-errors.ts";

const absent = () => new AssistantToolError("This selection is unavailable. Ask its owner to review sharing in Peers.");
const invalid = () => new AssistantToolError("Check the request and use the current reference from Peers.");
const fold = (text: string) => text.normalize("NFKC").toLowerCase().trim();
const ref = (s: Selection, line: number) => mac(s.share.secret,["task",s.share.id,s.share.revision,line]);

export class AssistantTools {
  private readonly store: AssistantStore;
  private readonly shares: AssistantShares;
  private readonly proposals: AssistantProposals;
  private readonly cursorKey = randomBytes(32);

  constructor(store: AssistantStore, shares: AssistantShares, proposals: AssistantProposals) {
    this.store = store;
    this.shares = shares;
    this.proposals = proposals;
  }

  access(c: Connection) {
    if (!this.store.usable(c)) throw absent();
    const docs = this.store.shares(c.id);
    const tools = ["peers_list_spaces","peers_read","peers_search","peers_list_tasks"];
    if (docs.some(s => !s.obsolete && s.capture)) tools.push("peers_propose_capture");
    if (docs.some(s => !s.obsolete && s.changes)) tools.push("peers_propose_task_change");
    if (tools.length > 4 || this.store.db.prepare("SELECT 1 FROM assistant_proposals WHERE connection_id=? LIMIT 1").get(c.id)) {
      tools.push("peers_proposal_status");
    }
    return {tools,call: (name: string, args: Record<string,unknown>) => {
      if (!tools.includes(name)) throw absent();
      const response = this.store.exclusive(() => {
        const latest = this.store.owned(c.id,c.owner);
        if (latest.generation !== c.generation) throw absent();
        const isRead = !name.includes("_propose_") && name !== "peers_proposal_status";
        try { this.store.charge(latest); }
        catch (e) {
          if (e instanceof Conflict) throw new AssistantToolError("Daily limit reached. Wait until the next UTC day.");
          throw e;
        }
        try {
          const result = this.run(latest,name,args);
          const shown = result.spaces ?? result.items;
          if (isRead && Array.isArray(shown) && shown.length) this.store.db.prepare("UPDATE assistant_connections SET last_read=? WHERE id=?")
            .run(this.store.now(),latest.id);
          this.store.audit(latest,name,"OK");
          return result;
        } catch (e) {
          // A rejected tool still consumes quota and persists stale-share detection.
          // Unexpected errors roll back the whole operation.
          if (!(e instanceof AssistantToolError)) throw e;
          this.store.audit(latest,name,"Declined");
          return e;
        }
      });
      if (response instanceof AssistantToolError) throw response;
      return response;
    }};
  }

  private select(c: Connection, id?: unknown): Selection[] {
    const items: Selection[] = [];
    for (const s of this.store.shares(c.id)) {
      if (id !== undefined && s.id !== id) continue;
      const doc = this.shares.current(s);
      if (doc) items.push(doc);
      else if (!s.obsolete) this.store.expireDocument(s.path,c.id);
    }
    if (id !== undefined && !items.length) throw absent();
    return items;
  }

  /** Cursors contain an offset and an authenticator. A refresh, account change, new
   * query or changed set of source revisions cannot reuse a previous page. */
  private page<T>(c: Connection, docs: Selection[], name: string, args: Record<string,unknown>, entries: T[], n: number) {
    const context = [c.id,c.generation,name,args.query,args.space_id,docs.map(x => x.share.revision)];
    const encode = (i: number) => i + "_" + mac(this.cursorKey,[context,i]);
    let start = 0;
    if (args.cursor !== undefined) {
      const token = String(args.cursor);
      start = Number(token.split("_")[0]);
      if (!Number.isSafeInteger(start) || start <= 0 || start >= entries.length || !same(encode(start),token)) throw invalid();
    }
    return {items:entries.slice(start,start+n),...(start+n < entries.length ? {next_cursor:encode(start+n)} : {})};
  }

  private run(c: Connection, name: string, args: Record<string,unknown>): Record<string,unknown> {
    const tz = this.store.app.settings.tz;
    if (name === "peers_proposal_status") return this.proposals.status(c,String(args.proposal_id));
    if (name === "peers_propose_capture" || name === "peers_propose_task_change") {
      const prior = this.proposals.replay(c,name,args);
      if (prior) return prior;
      let chosen: Selection;
      let edit: AssistantEdit;
      if (name === "peers_propose_capture") {
        chosen = this.select(c,args.space_id)[0]!;
        if (!chosen?.share.capture || (args.kind !== "task" && args.kind !== "note") || typeof args.text !== "string") throw absent();
        edit = {kind:args.kind,text:args.text};
      } else {
        const s = this.select(c).find(x=>x.share.revision===args.revision && x.share.changes);
        const t = s?.view.tasks.find(t=>ref(s,t.line)===args.task_ref);
        if (!s || !t) throw absent();
        chosen = s;
        if (args.operation === "reschedule" && args.time_zone === tz && args.field === "scheduled" && typeof args.date === "string" && t.scheduled) {
          edit = {kind:"reschedule",line:t.line,date:args.date};
        } else if (args.operation === "done") edit = {kind:"done",line:t.line};
        else throw invalid();
      }
      if (chosen.share.revision !== args.revision || !this.shares.current(chosen.share,true)) throw absent();
      return this.proposals.submit(c,name,args,chosen,edit);
    }
    const docs = this.select(c,args.space_id);
    const zone = docs.some(d => d.share.changes) ? {time_zone:tz} : {};
    switch (name) {
      case "peers_list_spaces":
        return {spaces:docs.map(({share:s})=>({
          space_id:s.id,label:s.label,revision:s.revision,capture:!!s.capture,changes:!!s.changes,
        })),...zone,...(!docs.length ? {message:"No current shares. Review this connection in Peers."} : {})};
      case "peers_read": {
        const d = docs[0];
        if (!d || args.space_id !== d.share.id) throw absent();
        const chunks: {line:number;text:string}[] = [];
        for (const [index,l] of d.view.lines.entries()) {
          const chars = Array.from(l.text);
          for (let i=0; i < chars.length; i+=1200) chunks.push({line:index+1,text:chars.slice(i,i+1200).join("")});
        }
        return {space_id:d.share.id,label:d.share.label,revision:d.share.revision,start:1,end:d.view.lines.length,
          ...this.page(c,docs,name,args,chunks,12)};
      }
      case "peers_search": {
        const query = fold(String(args.query));
        if (!query) throw invalid();
        const hits = [];
        for (const d of docs) {
          for (const [index,line] of d.view.lines.entries()) {
            const at = fold(line.text).indexOf(query);
            if (at < 0) continue;
            const start = Math.max(0,at-72);
            const excerpt = Buffer.from(line.text.slice(start,start+256)).toString("utf8");
            hits.push({space_id:d.share.id,label:d.share.label,revision:d.share.revision,line:index+1,excerpt});
          }
        }
        return {total:hits.length,...this.page(c,docs,name,args,hits,16)};
      }
      case "peers_list_tasks": {
        const tasks = docs.flatMap(d=>{
          const lines = new Map(d.view.lines.map((l,i)=>[l.line,i+1]));
          return d.view.tasks.map(t=>({
            space_id:d.share.id,label:d.share.label,revision:d.share.revision,task_ref:ref(d,t.line),line:lines.get(t.line),
            title:t.title,state:t.todo ?? "open",scheduled:t.scheduled,deadline:t.deadline,repeater:t.repeater,
          }));
        });
        return {total:tasks.length,...zone,...this.page(c,docs,name,args,tasks,12)};
      }
      default: throw invalid();
    }
  }
}
