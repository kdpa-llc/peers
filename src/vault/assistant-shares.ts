/** Contract 33. A fresh file read and the owner's exact preview are the only data source. */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, accessSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { appFolderOf } from "./apps.ts";
import { assistantView, type AssistantView } from "./assistant-content.ts";
import { AssistantStore, bad, clean, count, fields, opaque, unavailable, type Connection, type Share } from "./assistant-store.ts";
import { validateDef } from "./bots.ts";
import { sha256 } from "./files.ts";
import { BadRequest, Conflict, Forbidden } from "./http-errors.ts";
import { validateLayout, within } from "./layout.ts";
import { assertNoSymlink, checkRead, dirname, readVaultFileNoFollow } from "./paths.ts";
import { isVisibleVaultFile, kindOf } from "./vault.ts";

const MAX_PAGE = 256 * 1024;
const MAX_SHARES = 12;
const stale = () => new Conflict("The page or its permissions changed. Review the latest version.");
const privateText = /(?:-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-)?|xox[baprs]-)[a-zA-Z0-9_-]{16,}|\b(?:authorization|password|api[_ -]?key|access[_ -]?token|secret)\s*[:=]\s*\S+)/i;

export function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x,y);
}
export function mac(key: string | Buffer, parts: unknown[]): string {
  return createHmac("sha256",key).update(JSON.stringify(parts)).digest("base64url");
}

export type Selection = { share: Share; view: AssistantView; text: string; version: string };
type Page = { text: string; stamp: string; digest: string; view: AssistantView; readonly: boolean };

export class AssistantShares {
  readonly store: AssistantStore;
  private readonly key = randomBytes(32);
  constructor(store: AssistantStore) { this.store = store; }

  /** A settings proof is local to this running Peers, this owner and one account generation. */
  proof(parts: unknown[], when = this.store.now()): string {
    return when + "." + mac(this.key, [when,...parts]);
  }
  proofTime(proof: string): number {
    const when = Number(proof.split(".")[0]);
    const age = this.store.now() - when;
    if (!Number.isSafeInteger(when) || age < 0 || age > 600_000) throw stale();
    return when;
  }

  private readSource(path: string): Omit<Page,"view"> {
    const {root, layout} = this.store.app;
    try {
      if (checkRead(root,path) !== path || !isVisibleVaultFile(path) || kindOf(path) !== "page"
        || /^[a-z]:/i.test(path) || /(^|\/)(?:agents|claude|gemini|instructions|secrets?|credentials?)\.(?:md|markdown|org)$/i.test(path)
        || appFolderOf(root,dirname(path))) throw unavailable();
      // Fail closed on a layout change before the watcher sees it.
      const source = readVaultFileNoFollow(root,".peers/layout.json",{maxBytes:128*1024});
      if (!source) throw unavailable();
      const current = validateLayout(JSON.parse(source.data.toString("utf8")));
      for (const l of [layout,current]) {
        if ([l.hidden,l.sources,l.rules,l.paused,l.archive ? [l.archive] : []].some(patterns => within(path,patterns))) throw unavailable();
      }
      const f = readVaultFileNoFollow(root,path,{maxBytes:MAX_PAGE});
      if (!f || f.stat.nlink !== 1 || !f.stat.isFile() || f.data.includes(0)) throw unavailable();
      const text = f.data.toString("utf8");
      if (!Buffer.from(text).equals(f.data)) throw unavailable();
      const {dev,ino,ctimeMs,mtimeMs,size} = f.stat;
      const stamp = JSON.stringify([dev,ino,ctimeMs,mtimeMs,size]);
      return {text,stamp,digest:sha256(f.data),readonly:within(path,layout.readonly) || within(path,current.readonly) || !(f.stat.mode & 0o222)};
    } catch { throw unavailable(); }
  }

  private page(path: string, heading?: number): Page {
    const source = this.readSource(path);
    try {
      const view = assistantView(path,source.text,heading);
      if (view.text.length > 65_536 || view.lines.length > 4096 || view.tasks.length > 256 || view.headings.length > 512) {
        throw new BadRequest("Choose a shorter note or a smaller section.");
      }
      if (privateText.test(view.text) || privateText.test(JSON.stringify(view.tasks))) {
        throw new BadRequest("The text may contain a secret. Choose a different section.");
      }
      return {...source,view};
    } catch (error) {
      if (error instanceof BadRequest) throw error;
      throw unavailable();
    }
  }

  /** Check both current dispatch rules and their definitions on disk. A missing or
   * invalid definition must not quietly turn a file-triggered write into a safe one. */
  private writable(path: string, doc: Pick<Page,"readonly">): boolean {
    if (doc.readonly) return false;
    const {registry,root} = this.store.app;
    try {
      accessSync(join(root,path),constants.R_OK|constants.W_OK);
      accessSync(join(root,dirname(path)),constants.W_OK|constants.X_OK);
      const dir = ".peers/agents";
      assertNoSymlink(root,dir);
      if (!lstatSync(join(root,dir)).isDirectory() || registry.invalid.size) return false;
      const present = new Set<string>();
      for (const f of readdirSync(join(root,dir))) {
        if (!f.endsWith(".json")) continue;
        const data = readVaultFileNoFollow(root,dir+"/"+f,{maxBytes:128*1024});
        if (!data) return false;
        const def = validateDef(JSON.parse(data.data.toString("utf8")));
        if (def.id + ".json" !== f) return false;
        present.add(def.id);
        const bot = registry.get(def.id);
        for (const d of [def,bot?.def]) {
          for (const t of d?.triggers ?? []) {
            if (t.kind !== "file_change" || !t.enabled) continue;
            if (!bot || (d?.path != null && d.path !== bot.path)) return false;
            const scope = registry.triggerScope(bot,t);
            if (!scope || scope === path || path.startsWith(scope+"/")) return false;
          }
        }
      }
      return registry.list().every(b => present.has(b.def.id));
    } catch { return false; }
  }

  /** A local check has no connection identifier, export proof or write action. */
  inspect(body: Record<string,unknown>) {
    fields(body,["path"],["heading"]);
    const path = clean(body.path,512);
    const heading = body.heading === undefined ? undefined : count(body.heading,MAX_PAGE);
    const {start,end,text,headings} = this.page(path,heading).view;
    return {path,heading,start,end,text,headings};
  }

  private preview(c: Connection, path: string, heading: number | undefined, when?: number) {
    const doc = this.page(path, heading);
    const writable = this.writable(path,doc);
    const {start,end,text,headings,tasks} = doc.view;
    const publicTasks = tasks.map(({line,title,todo,scheduled,deadline,repeater}) => ({line,title,todo,scheduled,deadline,repeater}));
    const preview = {path,heading,headings,start,end,text,tasks:publicTasks,writable,
      ...(!writable ? {warning:"Read only. This note is protected or a file change could start an agent."} : {})};
    const version = this.proof(["share",c.owner,c.id,c.generation,doc.stamp,doc.digest,preview],when);
    return {doc,preview:{...preview,version}};
  }

  admin(owner: string, op: "preview" | "share" | "unshare", body: Record<string,unknown>) {
    const {store} = this;
    const answer = store.exclusive(() => {
      store.owner(owner);
      const c = store.owned(clean(body.id,160),owner);
      const shares = store.shares(c.id);
      if (op === "unshare") {
        fields(body,["id","space_id"]);
        const s = shares.find(x=>x.id===body.space_id);
        if (!s) throw unavailable();
        store.expireDocument(s.path,c.id);
        store.db.prepare("DELETE FROM assistant_shares WHERE id=?").run(s.id);
        store.db.prepare("UPDATE assistant_connections SET generation=generation+1 WHERE id=?").run(c.id);
        store.audit(c,"Removed share","Stopped",true);
        return {ok:true};
      }
      fields(body,["id","path",...(op === "share" ? ["label","version","capture","changes"] : [])],["heading"]);
      const path = clean(body.path,512);
      const heading = body.heading === undefined ? undefined : count(body.heading,MAX_PAGE);
      const proof = op === "share" ? clean(body.version,256) : undefined;
      const {doc,preview} = this.preview(c,path,heading,proof ? this.proofTime(proof) : undefined);
      if (op === "preview") return preview;
      if (!proof || !same(proof,preview.version)) throw stale();
      const label = clean(body.label,80);
      if (privateText.test(label) || typeof body.capture !== "boolean" || typeof body.changes !== "boolean") throw bad();
      if ((body.capture || body.changes) && !preview.writable) throw new Forbidden(preview.warning!);
      if (!preview.text.trim() && !preview.tasks.length) throw new BadRequest("Choose a section with visible text.");
      if (!shares.some(s=>s.path===path) && shares.length >= MAX_SHARES) throw new Conflict("Remove a share before adding another. Each account can have twelve.");
      if (shares.some(s=>s.path!==path && s.label.toLowerCase()===label.toLowerCase())) throw new Conflict("Use a distinct label for this account.");
      if (body.capture) {
        store.db.prepare("UPDATE assistant_shares SET capture=0 WHERE connection_id=?").run(c.id);
        store.db.prepare(`UPDATE assistant_proposals SET state='cancelled', payload=NULL,summary='Cancelled suggestion' WHERE connection_id=?
          AND state='pending' AND json_extract(payload,'$.kind') IN ('note','task')`).run(c.id);
      }
      store.expireDocument(path,c.id);
      store.db.prepare("DELETE FROM assistant_shares WHERE connection_id=? AND path=?").run(c.id,path);
      store.db.prepare(`INSERT INTO assistant_shares
        (id,connection_id,path,label,heading,capture,changes,revision,stamp,digest,secret,view_hash)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(opaque(),c.id,path,label,heading ?? null,Number(body.capture),Number(body.changes),
          opaque(),doc.stamp,doc.digest,opaque(32),sha256(JSON.stringify(doc.view)));
      store.db.prepare("UPDATE assistant_connections SET generation=generation+1 WHERE id=?").run(c.id);
      store.audit(c,"Shared selection","Confirmed",true,undefined,doc.digest);
      return {ok:true};
    });
    if (op !== "preview") store.notify(owner);
    return answer;
  }

  /** The complete source is only used here and for exact local edit preparation. */
  current(share: Share, writing = false): Selection | undefined {
    if (share.obsolete) return;
    try {
      const doc = this.page(share.path,share.heading ?? undefined);
      if (doc.stamp !== share.stamp || doc.digest !== share.digest || sha256(JSON.stringify(doc.view)) !== share.view_hash) return;
      if (writing && !this.writable(share.path,doc)) return;
      return {share,view:doc.view,text:doc.text,version:doc.stamp};
    } catch { return; }
  }

  allowUndo(path: string, hash: string): string {
    // Undo checks the exact whole-file hash and current write policy. No
    // unshared passage needs to be eligible for outside reading.
    const doc = this.readSource(path);
    if (doc.digest !== hash || !this.writable(path,doc)) throw stale();
    return doc.text;
  }
}
