/** One exact suggestion, a local decision and a version-checked receipt. Contracts 33 and 35. */
import { prepareAssistantEdit, type AssistantEdit } from "./assistant-content.ts";
import { AssistantToolError } from "./assistant-rpc.ts";
import { AssistantShares, same, type Selection } from "./assistant-shares.ts";
import { AssistantStore, bad, clean, DAY, fields, opaque, unavailable, type Connection, type Proposal } from "./assistant-store.ts";
import { sha256 } from "./files.ts";
import { partsIn } from "./schedules.ts";
import { BadRequest, Conflict } from "./http-errors.ts";

const changed = () => new Conflict("Changed since review. Check the note and review sharing again.");
const unsupported = () => new AssistantToolError("This change is unavailable. Check the selection, task and current version in Peers.");

type Draft = AssistantEdit & { reason?: string; zone: string };
type Reverse = { at: number; old: string; count: number; before: string; after: string };

/** Preserve only the changed span in private state for Undo. Keep the exact CRLFs. */
function patch(before: string, after: string) {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0, tail = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (tail < Math.min(a.length,b.length)-start && a[a.length-tail-1] === b[b.length-tail-1]) tail++;
  const aEnd = a.length - tail, bEnd = b.length - tail;
  const reverse: Reverse = {
    at:start, old:a.slice(start,aEnd).join("\n"), count:bEnd-start,
    before:sha256(before), after:sha256(after),
  };
  const undo = JSON.stringify({...reverse, oldCount:aEnd-start});
  const first = Math.max(0,start-2);
  const left = a.slice(first,aEnd+2).join("\n"), right = b.slice(first,bEnd+2).join("\n");
  if (before === after || left.length + right.length > 24_000 || undo.length > 8192) {
    throw new BadRequest("This edit needs review in the original note.");
  }
  return {before:left,after:right,undo};
}

function receiptHash(review: string, edit?: string): string {
  return sha256(JSON.stringify([review,edit]));
}

function fingerprint(c: Connection, name: string, args: Record<string,unknown>) {
  return {
    request:sha256(JSON.stringify([c.id,args.request_id])),
    payload:sha256(JSON.stringify([name,Object.keys(args).sort().map(k=>[k,args[k]])])),
  };
}

export class AssistantProposals {
  private readonly store: AssistantStore;
  private readonly shares: AssistantShares;
  constructor(store: AssistantStore, shares: AssistantShares) {
    this.store = store;
    this.shares = shares;
  }

  private find(id: string): Proposal {
    const row = this.store.db.prepare("SELECT * FROM assistant_proposals WHERE id=?").get(id) as Proposal | undefined;
    if (!row) throw unavailable();
    return row;
  }

  private active(c: Connection, p: Proposal): Selection | undefined {
    if (p.state !== "pending" || !p.payload || p.expires_at <= this.store.now() || !this.store.usable(c)) return;
    const s = this.store.shares(c.id).find(t=>t.id===p.space_id && t.revision===p.revision && t.path===p.path);
    const kind = (JSON.parse(p.payload) as Draft).kind;
    if (!s || ((kind === "note" || kind === "task") ? !s.capture : !s.changes)) return;
    return this.shares.current(s,true);
  }

  private state(c: Connection, p: Proposal, cache?: Map<string,boolean>) {
    if (p.state !== "pending") return p.state;
    if (this.store.now() >= p.expires_at) return "expired";
    // A list can contain many proposals for the same revision. Only cache
    // within this one synchronous response. Never reuse it for publication.
    const active = cache?.get(p.space_id) ?? !!this.active(c,p);
    cache?.set(p.space_id,active);
    return active ? "pending" : "outdated";
  }

  /** MCP receipt. Never include the path, review text, competing account or owner edits. */
  status(c: Connection, id: string): Record<string,unknown> {
    const p = this.store.db.prepare("SELECT * FROM assistant_proposals WHERE id=? AND connection_id=?").get(id,c.id) as Proposal | undefined;
    if (!p) throw unsupported();
    return {proposal_id:p.id,state:this.state(c,p),expires_at:p.expires_at,edited:!!p.edited};
  }

  replay(c: Connection, name: string, args: Record<string,unknown>) {
    const sig = fingerprint(c,name,args);
    const row = this.store.db.prepare("SELECT id,payload_hash FROM assistant_proposals WHERE connection_id=? AND request_hash=?")
      .get(c.id,sig.request) as {id:string;payload_hash:string}|undefined;
    if (!row) return;
    if (row.payload_hash !== sig.payload) throw new AssistantToolError("That request ID already has another proposal.");
    return this.status(c,row.id);
  }

  submit(c: Connection, name: string, args: Record<string,unknown>, d: Selection, edit: AssistantEdit): Record<string,unknown> {
    const {store} = this;
    const now = store.now(), zone = store.app.settings.tz;
    const reason = args.reason === undefined ? undefined : clean(args.reason,240);
    const payload = JSON.stringify({...edit,zone,reason});
    const existing = store.db.prepare("SELECT id,space_id,payload FROM assistant_proposals WHERE connection_id=? AND state='pending' AND expires_at>?")
      .all(c.id,now) as {id:string;space_id:string;payload:string}[];
    if (existing.some(row=>row.space_id===d.share.id && row.payload===payload)) {
      throw new AssistantToolError("An identical suggestion is already waiting for review.");
    }
    if (existing.length >= 24) throw new AssistantToolError("Review existing proposals in Peers before adding more.");
    const sig = fingerprint(c,name,args);
    const {share:s} = d;
    const id = opaque();
    let summary: string;
    try {
      const result = prepareAssistantEdit(s.path,d.text,s.heading ?? undefined,edit,zone,now);
      patch(d.text,result.text);
      summary = result.summary;
    } catch { throw unsupported(); }
    store.db.prepare(`INSERT INTO assistant_proposals
      (id,connection_id,space_id,path,revision,request_hash,payload_hash,payload,summary,state,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`)
      .run(id,c.id,s.id,s.path,s.revision,sig.request,sig.payload,payload,summary,now,Math.min(c.expires_at,now+DAY));
    store.audit(c,"Proposed","Pending",false,id,s.digest);
    store.notify(c.owner);
    return {...this.status(c,id),message:"Proposed. Only your owner can approve this change in Peers."};
  }

  private describe(c: Connection, p: Proposal, undo = false, cache?: Map<string,boolean>) {
    const reason = p.payload && (JSON.parse(p.payload) as Draft).reason;
    return {
      id:p.id,connection_id:c.id,client:c.client,label:c.label,path:p.path,summary:p.summary,
      state:this.state(c,p,cache),created_at:p.created_at,expires_at:p.expires_at,edited:!!p.edited,
      ...(reason ? {reason} : {}),...(undo && this.canUndo(c,p) ? {can_undo:true} : {}),
    };
  }

  /** Return only this owner's proposals. Raw note content requires a separate review. */
  list(owner: string, pendingOnly = false) {
    const rows = this.store.db.prepare(`SELECT p.* FROM assistant_proposals p
      JOIN assistant_connections c ON c.id=p.connection_id WHERE c.owner=?
      AND (p.state='pending' OR (?=0 AND p.created_at>=?))
      ORDER BY (p.state='pending') DESC, p.created_at DESC, p.rowid DESC LIMIT 320`)
      .all(owner,pendingOnly ? 1 : 0,this.store.now()-7*DAY) as Proposal[];
    const cache = new Map<string,boolean>();
    return rows.map(p=>this.describe(this.store.byId(p.connection_id)!,p,!pendingOnly,cache))
      .filter(p=>!pendingOnly || p.state === "pending");
  }

  private related(c: Connection, p: Proposal) {
    const {db} = this.store;
    const rows = db.prepare(`SELECT p.* FROM assistant_proposals p
      JOIN assistant_connections c ON c.id=p.connection_id WHERE c.owner=? AND p.path=?
      AND p.id<>? AND p.state='pending' AND p.expires_at>? ORDER BY p.created_at DESC`)
      .all(c.owner,p.path,p.id,this.store.now()) as Proposal[];
    const cache = new Map<string,boolean>();
    const competing = rows.map(t=>this.describe(this.store.byId(t.connection_id)!,t,false,cache)).filter(t=>t.state==="pending");
    const rowsAffected = db.prepare(`SELECT c.owner,c.label,s.id FROM assistant_connections c
      JOIN assistant_shares s ON s.connection_id=c.id WHERE s.path=? AND s.obsolete=0
      AND c.state='linked' AND c.expires_at>? ORDER BY c.rowid`)
      .all(p.path,this.store.now()) as {owner:string;label:string;id:string}[];
    const affected = rowsAffected.filter(r=>r.owner===c.owner).map(r=>r.label);
    const other = rowsAffected.length-affected.length;
    if (other) affected.push(other===1 ? "1 other owner’s connection" : other+" other owners’ connections");
    // Bind the review to the actual set, never expose other owners' labels or IDs.
    return {competing,affected,grants:rowsAffected.map(r=>r.id)};
  }

  private plan(c: Connection, p: Proposal, edit: string | undefined, when: number) {
    const d = this.active(c,p);
    if (!d || !p.payload) throw changed();
    const {zone: originalZone,reason: _reason,...draft} = JSON.parse(p.payload) as Draft;
    const zone = this.store.app.settings.tz;
    if (zone !== originalZone) throw changed();
    const reviewed = partsIn(zone,new Date(when));
    const now = partsIn(zone,new Date(this.store.now()));
    if (reviewed.y !== now.y || reviewed.m !== now.m || reviewed.d !== now.d) throw changed();
    const original = "text" in draft ? draft.text : "date" in draft ? draft.date : undefined;
    if (edit !== undefined) {
      if ("text" in draft) draft.text = edit;
      else if ("date" in draft) draft.date = edit;
      else throw bad();
    }
    const {share:s} = d;
    let result;
    try { result = prepareAssistantEdit(s.path,d.text,s.heading ?? undefined,draft,zone,when); }
    catch { throw new BadRequest("This change cannot be made here. Check the original note."); }
    const {before,after,undo} = patch(d.text,result.text);
    const {competing,affected,grants} = this.related(c,p);
    const review = this.shares.proof(["review",c.id,c.owner,c.generation,p.id,p.reviewed,p.payload_hash,
      p.revision,p.expires_at,zone,edit,sha256(result.text),competing.map(t=>t.id),affected,grants],when);
    return {source:d.text,result:result.text,undo,edited:edit!==undefined && edit!==original,
      preview:{proposal:this.describe(c,p),before,after,kind:draft.kind,original,review,competing,affected}};
  }

  admin(owner: string, op: "review" | "apply" | "decline" | "undo", body: Record<string,unknown>, authorize: () => void) {
    const {store} = this;
    fields(body,op === "apply" ? ["id","review"] : ["id"],op === "review" || op === "apply" ? ["edit"] : []);
    const id = clean(body.id,160), edit = body.edit === undefined ? undefined : clean(body.edit,500);
    const p = this.find(id);
    const c = store.owned(p.connection_id,owner,false);
    authorize();
    if (op === "review") {
      return store.exclusive(() => {
        const next = store.db.prepare("UPDATE assistant_proposals SET reviewed=reviewed+1 WHERE id=? AND state='pending' RETURNING *")
          .get(id) as Proposal | undefined;
        if (!next) throw changed();
        return this.plan(c,next,edit,store.now()).preview;
      });
    }
    if (op === "decline") {
      store.exclusive(() => {
        if (p.state === "declined") return;
        if (!store.db.prepare("UPDATE assistant_proposals SET state='declined',payload=NULL WHERE id=? AND state='pending'").run(id).changes) throw changed();
        store.audit(c,"Declined","No change",true,id);
      });
    } else if (op === "undo") {
      if (p.state === "reverted") return {ok:true};
      if (!this.canUndo(c,p)) throw changed();
      const data = JSON.parse(p.undo_data!) as Reverse & {oldCount:number};
      const source = this.shares.allowUndo(p.path,data.after);
      const lines = source.split("\n");
      lines.splice(data.at,data.count,...(data.oldCount ? data.old.split("\n") : []));
      const result = lines.join("\n");
      if (sha256(result) !== data.before) throw changed();
      this.publish(c,p,source,result,true,authorize);
    } else {
      const review = clean(body.review,256);
      if (p.state === "saved") {
        const applied = store.db.prepare("SELECT receipt_hash FROM assistant_approvals WHERE proposal_id=?").get(p.id);
        if (applied?.receipt_hash !== receiptHash(review,edit)) throw changed();
        return {ok:true};
      }
      const when = this.shares.proofTime(review);
      const {preview,source,result,undo,edited} = this.plan(c,p,edit,when);
      if (!same(review,preview.review)) throw changed();
      this.publish(c,p,source,result,false,authorize,{undo,edited,review,edit,when});
    }
    store.notify(owner);
    return {ok:true};
  }

  private canUndo(c: Connection, p: Proposal): boolean {
    if (!p.undo_data || p.state!=="saved" || p.undo_until <= this.store.now()) return false;
    try {
      return this.store.app.captures.reviewedStatus(p.id,this.store.owner(c.owner)) === "saved";
    } catch { return false; }
  }

  private publish(c: Connection,p: Proposal,source:string,result:string,undo:boolean,authorize:()=>void,
    decision?: {undo:string;edited:boolean;review:string;edit?:string;when:number}): void {
    const {store} = this;
    const actor = store.owner(c.owner);
    const key = undo ? p.id+".undo" : p.id;
    store.exclusive(()=>{
      authorize();
      const latest = store.owned(c.id,c.owner,!undo);
      if (!undo && latest.generation!==c.generation) throw changed();
      const row = store.db.prepare(`UPDATE assistant_proposals SET state='applying', undoing=?, undo_data=?,
        undo_until=?, edited=? WHERE id=? AND state=? AND reviewed=?`)
        .run(+undo,decision?.undo ?? p.undo_data,undo ? p.undo_until : store.now()+DAY,
          decision ? +decision.edited : p.edited,p.id,undo ? "saved":"pending",p.reviewed);
      if (!row.changes) throw changed();
      if (decision) store.db.prepare("INSERT INTO assistant_approvals(proposal_id,receipt_hash) VALUES(?,?)")
        .run(p.id,receiptHash(decision.review,decision.edit));
    });
    let published = false;
    try {
      store.app.captures.replaceReviewed(key,p.path,source,result,actor,()=>{
        authorize();
        store.owner(c.owner);
        const current = this.find(p.id);
        if (current.state!=="applying" || current.reviewed!==p.reviewed || !!current.undoing!==undo) throw changed();
        if (undo) {
          if (p.undo_until <= store.now() || !this.canUndo(c,p) ||
              this.shares.allowUndo(p.path,sha256(source))!==source) throw changed();
        } else if (decision) {
          if (!store.trusted()) throw changed();
          const latest = store.owned(c.id,c.owner);
          this.shares.proofTime(decision.review);
          const check = this.plan(latest,{...current,state:"pending"},decision.edit,decision.when);
          if (!same(decision.review,check.preview.review) || result!==check.result || source!==check.source) throw changed();
        } else throw changed();
      },()=>{
        // Synchronous callback immediately after the filesystem rename.
        published = true;
        this.finish(c,p,undo,sha256(result));
      });
    } catch (err) {
      if (published) this.recover(c,this.find(p.id));
      else store.exclusive(()=>{
        // We are still in the same process and the rename never took place.
        // A refused Undo leaves the original successful receipt intact.
        if (this.find(p.id).state !== "applying") return;
        if (undo) {
          store.db.prepare("UPDATE assistant_proposals SET state='saved',undoing=0 WHERE id=?").run(p.id);
        } else {
          store.db.prepare("UPDATE assistant_proposals SET state='outdated',undoing=0,undo_data=NULL,edited=0 WHERE id=?").run(p.id);
          store.db.prepare("DELETE FROM assistant_approvals WHERE proposal_id=?").run(p.id);
        }
        store.audit(c,undo ? "Undo refused" : "Apply refused","No change",true,p.id);
      });
      throw err;
    }
  }

  private finish(c: Connection,p: Proposal,undo:boolean,hash: string): void {
    const state = undo ? "reverted" : "saved";
    const result = this.store.db.prepare(`UPDATE assistant_proposals SET state=?,undoing=0,
      undo_data=CASE WHEN ?=1 THEN NULL ELSE undo_data END
      WHERE id=? AND state='applying'`).run(state,+undo,p.id);
    if (!result.changes) throw changed();
    this.store.expireDocument(p.path);
    this.store.audit(c,undo ? "Undo" : "Applied",state,true,p.id,hash);
  }

  /** No repeat publication on restart. A stage with missing evidence needs local inspection. */
  private recover(c: Connection,p: Proposal): void {
    if (p.state!=="applying") return;
    const {store} = this;
    const undo = !!p.undoing;
    let status = "uncertain";
    try {
      status = store.app.captures.reviewedStatus(p.id+(undo ? ".undo":""),store.owner(c.owner));
    } catch { /* unavailable or interrupted */ }
    store.exclusive(()=>{
      if (this.find(p.id).state !== "applying") return;
      if (status==="saved" && p.undo_data) {
        const data = JSON.parse(p.undo_data) as Reverse;
        this.finish(c,p,undo,undo ? data.before : data.after);
      } else {
        store.db.prepare("UPDATE assistant_proposals SET state='uncertain',payload=NULL,undo_data=NULL WHERE id=?").run(p.id);
        store.expireDocument(p.path);
        store.audit(c,"Check source","Uncertain",true,p.id);
      }
    });
  }

  recoverAll(): void {
    const rows = this.store.db.prepare("SELECT * FROM assistant_proposals WHERE state='applying'").all() as Proposal[];
    for (const p of rows) this.recover(this.store.byId(p.connection_id)!,p);
  }
}
