/**
 * Direct note and task capture (ADR 0042, contract #17). A preview has no side
 * effects. One commit publishes a complete file, never a sequence of task POSTs.
 */
import {
  accessSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync,
  openSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { appFolderOf, pageTasks } from "./apps.ts";
import { sha256 } from "./files.ts";
import { BadRequest, Conflict, Forbidden, HttpError, NotFound } from "./http-errors.ts";
import { PAGE_EXT, within, type Layout } from "./layout.ts";
import { parseMarkdown } from "./markdown.ts";
import { DEFAULT_DONE, DEFAULT_TODO, isOrgPath, orgKeywords, parseOrg } from "./org.ts";
import { basename, checkRead, dirname, readVaultFileNoFollow } from "./paths.ts";
import type { VaultUser } from "./state.ts";
import { isVisibleVaultFile, MAX_TREE_DEPTH, type Vault, type TreeNode } from "./vault.ts";

export type CaptureDraft =
  | { kind: "create"; path: string; text: string }
  | { kind: "append"; path: string; title: string; text: string }
  | { kind: "tasks"; path: string; items: string[] };

type Row = {
  user_id: string; id: string; request_hash: string; kind: CaptureDraft["kind"]; path: string;
  before_hash: string; before_size: number; after_hash: string; lines_json: string;
  phase: "writing" | "saved" | "undoing" | "undone"; stamp: string;
};
type Snapshot = { data: Buffer; stamp: string; mode: number; parent: string };
type CaptureHooks = {
  vault: Vault;
  db: DatabaseSync;
  layout: () => Layout;
  now: () => string;
  isDeleted: (path: string) => boolean;
  before: (path: string) => void;
  after: (path: string, data: Buffer, actor: VaultUser) => void;
};
const MAX_BYTES = 2 * 1024 * 1024;
const ID = /^[a-zA-Z0-9_-]{16,96}$/;
const changed = () => new Conflict("This page changed. Review the latest version before saving.");
const blocked = () => new Forbidden("This destination is unavailable. Choose another page or folder.");
function record(raw: unknown, keys: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).some((key) => !keys.includes(key))) throw new BadRequest("Invalid capture request.");
  return raw as Record<string, unknown>;
}
function value(raw: unknown, label: string, max: number, single = false): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > max || /[\0\uD800-\uDFFF]/u.test(raw)
    || (single && (raw !== raw.trim() || /[\r\n\u2028\u2029]/.test(raw)))) {
    throw new BadRequest(label + " must be " + (single ? "one line" : "text") + " of 1–" + max + " characters.");
  }
  return raw;
}
function operationId(raw: unknown): string {
  if (typeof raw !== "string" || !ID.test(raw)) throw new BadRequest("Invalid capture id.");
  return raw;
}
export function captureDraft(input: unknown): CaptureDraft {
  const d = record(input, ["kind", "path", "text", "title", "items"]);
  const path = value(d.path, "File name", 512, true);
  if (d.kind === "tasks") {
    if ("text" in d || "title" in d || !Array.isArray(d.items) || d.items.length < 1 || d.items.length > 100) {
      throw new BadRequest("Choose 1–100 tasks on one page.");
    }
    return { kind: "tasks", path, items: d.items.map((s, i) => value(s, "Task " + (i + 1), 500, true)) };
  }
  if ("items" in d) throw new BadRequest("A note cannot contain a task batch.");
  const text = value(d.text, "Note", 65536);
  if (d.kind === "create" && !("title" in d)) return { kind: "create", path, text };
  if (d.kind === "append") return { kind: "append", path, text, title: value(d.title, "Heading", 180, true) };
  throw new BadRequest("Choose a new Markdown file, a page entry or a task list.");
}

/** Preserve every existing byte, including metadata, blank lines and mixed EOLs. */
export function prepareInsert(draft: CaptureDraft, data: Buffer): { insert: string; lines: number[] } {
  if (draft.kind === "create") return { insert: draft.text, lines: [1] };
  const original = data.toString("utf8");
  if (!Buffer.from(original).equals(data) || original.includes("\0")) {
    throw new BadRequest("Choose a UTF-8 text page.");
  }
  const org = isOrgPath(draft.path);
  const eol = /\r\n|\n|\r/.exec(original)?.[0] ?? "\n";
  const normalized = original.replace(/\r\n?/g, "\n");
  const gap = !original || normalized.endsWith("\n\n") ? "" : normalized.endsWith("\n") ? eol : eol + eol;
  const line = (original + gap).split(/\r\n|\r|\n/).length;
  let body: string;
  if (draft.kind === "tasks") {
    let prefix = "- [ ] ";
    if (org) {
      const { open } = orgKeywords(normalized.split("\n"));
      const keyword = open.includes("TODO") ? "TODO" : open[0];
      if (!keyword) throw new BadRequest("This file has no open task status. Choose another page.");
      prefix = `* ${keyword} `;
    }
    body = draft.items.map((item) => prefix + item).join(eol) + eol;
  } else {
    body = (org ? "* " : "## ") + draft.title + eol + draft.text.replace(/\r\n?|\n/g, eol);
    if (!body.endsWith(eol)) body += eol;
  }
  const insert = gap + body;
  const doc = org ? parseOrg(original + insert) : parseMarkdown(original + insert);
  if (draft.kind === "append") {
    const heading = doc.blocks.find((block) => block.line[0] === line && block.t === "heading");
    const first = draft.title.trim().split(/\s+/, 1)[0]!;
    if (!heading || heading.t !== "heading" || heading.todo || (org && (DEFAULT_TODO.includes(first) || DEFAULT_DONE.includes(first)))) {
      throw new BadRequest("Use a plain heading without a task keyword, or choose a different page.");
    }
    return { insert, lines: [line] };
  }
  // A dangling code block or a custom Org keyword can absorb/change a task.
  // Verify the same parser the task index uses can find every proposed entry.
  const added = pageTasks(draft.path, doc.blocks).filter((task) => task.line >= line);
  const lines = draft.items.map((_, i) => line + i);
  for (const [i, at] of lines.entries()) {
    const task = added[i];
    if (!task || task.done || task.line !== at || !task.title.trim()) {
      throw new BadRequest("Task " + (i + 1) + " would not appear as an open task here. Check the page or choose another.");
    }
  }
  return { insert, lines };
}

function isProtected(path: string, layout: Layout): boolean {
  if (!path) return false;
  return within(path, layout.hidden) || within(path, layout.readonly) || within(path, layout.rules)
    || within(path, layout.sources) || (!!layout.archive && within(path, [layout.archive]));
}
function identity(s: Stats): string { return [s.dev, s.ino].join(":"); }
function stamp(s: Stats): string { return [identity(s), s.mtimeMs, s.ctimeMs, s.size].join(":"); }

// While a write is pending, keep enough evidence to distinguish an unpublished file,
// an interrupted exclusive link and a completed rename. Never sweep by suffix alone.
type Stage = { file: string; inode: string; base: string; parent: string; blank?: string };
function pendingStage(row: Row): Stage | undefined {
  if (row.phase !== "writing" && row.phase !== "undoing") return;
  if (!row.stamp.startsWith("{")) return;
  const value = JSON.parse(row.stamp) as Stage;
  if (/^\.[0-9a-f]{32}\.peers-tmp$/.test(value.file) && typeof value.inode === "string"
    && typeof value.base === "string" && typeof value.parent === "string") return value;
}

export class Captures {
  private readonly env: CaptureHooks;
  constructor(env: CaptureHooks) {
    this.env = env;
    // Recover only stages named by this vault's journal. No user content is read into
    // receipts here. A client must still have access when it checks the result.
    const pending = env.db.prepare("SELECT * FROM vault_captures WHERE phase IN ('writing','undoing')").all() as Row[];
    for (const row of pending) {
      try { this.check(row.path); this.recoverStage(row); } catch { /* Leave uncertain results for an authorised check. */ }
    }
  }

  targets(): { inbox?: string; folders: string[]; pages: string[] } {
    const { vault } = this.env;
    const layout = this.env.layout();
    const folders: string[] = [];
    const pages: string[] = [];
    const skip = (path: string) => isProtected(path, layout) || !!appFolderOf(vault.root, path);
    const walk = (n: TreeNode): void => {
      if (isProtected(n.path, layout)) return;
      const isFolder = n.type === "dir";
      if (!isFolder && (n.kind !== "page" || (n.size ?? 0) > MAX_BYTES)) return;
      try {
        accessSync(join(vault.root, n.path), constants.W_OK | constants.R_OK);
        if (!isFolder) {
          const st = lstatSync(join(vault.root, n.path));
          if (!st.isFile() || st.nlink !== 1 || !(st.mode & 0o222)) return;
        }
      } catch { return; }
      (isFolder ? folders : pages).push(n.path);
      for (const c of n.children ?? []) walk(c);
    };
    walk(vault.tree({ skipDir: skip }));
    const inbox = layout.inbox;
    return { folders, pages, ...(inbox && (folders.includes(inbox) || pages.includes(inbox)) ? { inbox } : {}) };
  }

  private check(path: string): void {
    const { root } = this.env.vault;
    if (/^[A-Za-z]:/.test(path) || checkRead(root, path) !== path || !isVisibleVaultFile(path)
      || !PAGE_EXT.test(path) || path.split("/").length - 1 > MAX_TREE_DEPTH
      || isProtected(path, this.env.layout()) || appFolderOf(root, dirname(path))) throw blocked();
  }

  private read(path: string, create = false): Snapshot {
    this.check(path);
    const { root } = this.env.vault;
    const dir = join(root, dirname(path));
    const abs = join(root, path);
    let parent: string;
    try {
      const folder = lstatSync(dir);
      if (!folder.isDirectory() || !(folder.mode & 0o222)) throw blocked();
      accessSync(dir, constants.W_OK | constants.X_OK);
      parent = identity(folder);
    } catch { throw blocked(); }
    if (create) {
      if (!/\.md$/i.test(path) || !basename(path).slice(0, -3).trim()) throw new BadRequest("Choose a Markdown file name ending in .md.");
      if (lstatSync(abs, { throwIfNoEntry: false }) || this.env.isDeleted(path)) {
        throw new Conflict("That name is in use or has a kept copy. Choose another name.");
      }
      return { data: Buffer.alloc(0), stamp: "", mode: 0o644 & ~process.umask(), parent };
    }
    try {
      const file = readVaultFileNoFollow(root, path, { maxBytes: MAX_BYTES });
      if (!file) throw new BadRequest("Choose a page smaller than 2 MiB.");
      if (file.stat.nlink !== 1 || !(file.stat.mode & 0o222)) throw blocked();
      accessSync(abs, constants.R_OK | constants.W_OK);
      if (stamp(lstatSync(abs)) !== stamp(file.stat)) throw changed();
      return { data: file.data, stamp: stamp(file.stat), mode: file.stat.mode & 0o777, parent };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new NotFound("This page is no longer here.");
      throw blocked();
    }
  }

  private plan(draft: CaptureDraft, user: VaultUser) {
    const { path, kind } = draft;
    const before = this.read(path, kind === "create");
    const { insert, lines } = prepareInsert(draft, before.data);
    const data = Buffer.concat([before.data, Buffer.from(insert)]);
    if (data.length > MAX_BYTES) throw new BadRequest("The result would exceed 2 MiB. Choose another page.");
    const version = sha256(JSON.stringify([user.id, draft, before.parent, before.stamp, sha256(data)]));
    return { before, data, preview: { version, path, kind, count: lines.length, lines, insert } };
  }

  preview(input: unknown, user: VaultUser) { return this.plan(captureDraft(input), user).preview; }

  private lookup(id: string, user: VaultUser): Row | undefined {
    const query = this.env.db.prepare("SELECT * FROM vault_captures WHERE user_id=? AND id=?");
    let row = query.get(user.id, id) as Row | undefined;
    if (!row) return;
    this.check(row.path);
    if (pendingStage(row)) {
      this.recoverStage(row);
      row = query.get(user.id, id) as Row | undefined;
      if (row) this.check(row.path);
    }
    return row;
  }

  private exclusive<T>(run: () => T): T {
    const { db } = this.env;
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = run();
      db.exec("COMMIT");
      return value;
    } catch (err) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw err;
    }
  }

  private reserved(row: Row): boolean {
    return !!this.env.db.prepare(
      "SELECT 1 FROM vault_captures WHERE user_id=? AND id=? AND phase=? AND stamp=?",
    ).get(row.user_id, row.id, row.phase, row.stamp);
  }

  private release(row: Row, base: string): void {
    const { db } = this.env;
    if (row.phase === "undoing") {
      db.prepare("UPDATE vault_captures SET phase='saved', stamp=? WHERE user_id=? AND id=? AND phase='undoing' AND stamp=?")
        .run(base, row.user_id, row.id, row.stamp);
    } else {
      db.prepare("DELETE FROM vault_captures WHERE user_id=? AND id=? AND phase='writing' AND stamp=?")
        .run(row.user_id, row.id, row.stamp);
    }
  }

  /** The name alone never proves a temp file is ours. A newly opened,
   * untouched empty file is also recoverable before the first write. */
  private stageFile(row: Row, stage: Stage, allowBlank: boolean): Stats | undefined {
    const { root } = this.env.vault;
    const dir = dirname(row.path);
    const rel = dir ? dir + "/" + stage.file : stage.file;
    if (identity(lstatSync(join(root, dir))) !== stage.parent) return;
    const file = readVaultFileNoFollow(root, rel, { maxBytes: MAX_BYTES });
    if (!file || identity(file.stat) !== stage.inode || stamp(file.stat) !== stamp(lstatSync(join(root, rel)))) return;
    if (allowBlank && !file.data.length && stamp(file.stat) === stage.blank) return file.stat;
    const digest = row.phase === "writing" ? row.after_hash : row.before_hash;
    return sha256(file.data) === digest ? file.stat : undefined;
  }

  private recoverStage(row: Row): void {
    const stage = pendingStage(row);
    if (!stage) return;
    const { root } = this.env.vault;
    const dir = dirname(row.path);
    const rel = dir ? dir + "/" + stage.file : stage.file;
    const tmp = join(root, rel);
    // A rename consumes the staged name. Unless that name still exists we need
    // positive evidence of publication and leave an uncertain result locked.
    if (!lstatSync(tmp, { throwIfNoEntry: false })) return;
    this.exclusive(() => {
      if (!this.reserved(row)) return;
      const staged = this.stageFile(row, stage, true);
      const write = row.phase === "writing";
      if (!staged) return;
      const dest = lstatSync(join(root, row.path), { throwIfNoEntry: false });
      // link() succeeded but unlink() was interrupted. Remove just the staged name.
      if (row.kind === "create" && dest?.isFile() && identity(dest) === stage.inode && staged.nlink === 2) {
        unlinkSync(tmp);
        return;
      }
      if (staged.nlink !== 1 || (row.kind === "create" && dest)) return;
      if (row.kind !== "create") {
        const original = this.read(row.path);
        if (original.stamp !== stage.base || sha256(original.data) !== (write ? row.before_hash : row.after_hash)) return;
      }
      unlinkSync(tmp);
      this.release(row, stage.base);
    });
  }

  /** A pending row is resolved only by the inode staged for that operation AND its hash. */
  private resolve(row: Row, user: VaultUser) {
    const pending = row.phase === "writing" || row.phase === "undoing";
    let file: Snapshot | undefined;
    try { file = this.read(row.path); } catch (err) {
      if (err instanceof Forbidden) throw err;
      // A later move/delete should not turn a confirmed write into another attempt.
    }
    if (pending) {
      const saved = row.phase === "writing";
      const inode = pendingStage(row)?.inode ?? row.stamp;
      if (!file || !file.stamp.startsWith(inode + ":")
        || sha256(file.data) !== (saved ? row.after_hash : row.before_hash)) return;
      this.env.after(row.path, file.data, user);
      const phase = saved ? "saved" : "undone";
      this.env.db.prepare("UPDATE vault_captures SET phase=?, stamp=? WHERE user_id=? AND id=? AND phase=?")
        .run(phase, file.stamp, user.id, row.id, row.phase);
      row.phase = phase;
      row.stamp = file.stamp;
    }
    const lines = JSON.parse(row.lines_json) as number[];
    const undone = row.phase === "undone";
    return {
      id: row.id, kind: row.kind, path: row.path, hash: undone ? row.before_hash : row.after_hash,
      lines, count: lines.length, undone,
      can_undo: !undone && row.kind !== "create" && !!file && file.stamp === row.stamp && sha256(file.data) === row.after_hash,
    };
  }

  status(raw: unknown, user: VaultUser) {
    const row = this.lookup(operationId(raw), user);
    if (!row) return { state: "missing" as const };
    const receipt = this.resolve(row, user);
    if (!receipt) return { state: "unknown" as const };
    return { state: receipt.undone ? "undone" as const : "saved" as const, receipt };
  }

  private confirmed(row: Row, user: VaultUser) {
    const receipt = this.resolve(row, user);
    if (!receipt) throw new HttpError(503, "The result is uncertain. Check the file before doing anything else.");
    return receipt;
  }

  commit(raw: unknown, user: VaultUser) {
    const req = record(raw, ["id", "draft", "version"]);
    const id = operationId(req.id);
    const draft = captureDraft(req.draft);
    if (typeof req.version !== "string" || !/^[a-f0-9]{64}$/.test(req.version)) throw new BadRequest("Preview this capture first.");
    const digest = sha256(JSON.stringify([draft, req.version]));
    const prior = this.lookup(id, user);
    if (prior) {
      if (prior.request_hash !== digest) throw new Conflict("This capture id already belongs to another request.");
      return this.confirmed(prior, user);
    }
    const { before, data, preview } = this.plan(draft, user);
    if (preview.version !== req.version) throw changed();
    const row: Row = {
      user_id: user.id, id, request_hash: digest, kind: draft.kind, path: draft.path,
      before_hash: sha256(before.data), before_size: before.data.length, after_hash: sha256(data),
      lines_json: JSON.stringify(preview.lines), phase: "writing", stamp: "",
    };
    return this.publish(row, user, before, data);
  }

  undo(raw: unknown, user: VaultUser) {
    const id = operationId(record(raw, ["id"]).id);
    const row = this.lookup(id, user);
    if (!row) throw new NotFound("This capture does not exist.");
    const receipt = this.confirmed(row, user);
    if (receipt.undone) return receipt;
    if (!receipt.can_undo) throw new Conflict("Undo would remove other work. Open the file to review it.");
    const file = this.read(row.path);
    const prefix = file.data.subarray(0, row.before_size);
    if (file.stamp !== row.stamp || sha256(file.data) !== row.after_hash || sha256(prefix) !== row.before_hash) throw changed();
    return this.publish({ ...row, phase: "undoing" }, user, file, prefix);
  }

  /** Contract 35. This namespace contains a dot so no capture request or Undo can address it.
   * A reviewed replacement uses the same staged identity and interruption recovery as capture.
   * Approval is verified again under the publication lock. */
  replaceReviewed(
    id: string, path: string, expected: string, result: string, user: VaultUser,
    verify: () => void, committed: () => void,
  ): void {
    const before = this.read(path);
    const data = Buffer.from(result);
    if (data.length > MAX_BYTES || !Buffer.from(expected).equals(before.data) || data.equals(before.data)) throw changed();
    const row: Row = {
      user_id: user.id, id: "outside." + id, request_hash: sha256(id), kind: "append", path,
      before_hash: sha256(before.data), before_size: before.data.length, after_hash: sha256(data),
      lines_json: "[]", phase: "writing", stamp: "",
    };
    this.publish(row, user, before, data, { verify, committed });
  }

  reviewedStatus(id: string, user: VaultUser): "missing" | "uncertain" | "saved" | "changed" {
    const row = this.lookup("outside." + id, user);
    if (!row) return "missing";
    const receipt = this.resolve(row, user);
    return !receipt ? "uncertain" : receipt.can_undo ? "saved" : "changed";
  }

  private publish(row: Row, user: VaultUser, before: Snapshot, data: Buffer,
    review?: { verify: () => void; committed: () => void }) {
    const { db, vault } = this.env;
    const abs = join(vault.root, row.path);
    const create = row.kind === "create";
    const undo = row.phase === "undoing";
    if (!create) this.env.before(row.path);
    const tmp = join(vault.root, dirname(row.path), "." + randomBytes(16).toString("hex") + ".peers-tmp");
    let staged: Stage | undefined;
    let claimed = false;
    let published = false;
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        const blank = fstatSync(fd);
        staged = { file: basename(tmp), inode: identity(blank), blank: stamp(blank), base: before.stamp, parent: before.parent };
        row.stamp = JSON.stringify(staged);
        // Autocommit the claim before the first byte of user content. A crash
        // before this point can leave only a new, empty 0600 file.
        const result = undo
          ? db.prepare("UPDATE vault_captures SET phase='undoing', stamp=? WHERE user_id=? AND id=? AND phase='saved' AND stamp=?")
            .run(row.stamp, user.id, row.id, before.stamp)
          : db.prepare(`INSERT OR IGNORE INTO vault_captures
              (user_id,id,request_hash,kind,path,before_hash,before_size,after_hash,lines_json,phase,stamp,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(user.id, row.id, row.request_hash, row.kind, row.path, row.before_hash, row.before_size,
              row.after_hash, row.lines_json, row.phase, row.stamp, this.env.now());
        if (!result.changes) throw new Conflict("Another request is checking this capture. Check its status.");
        claimed = true;
        writeFileSync(fd, data);
        fchmodSync(fd, before.mode);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      // The last check and publication are synchronous. An unrelated external
      // editor has no shared lock with us. See ADR 0042 for the precise boundary.
      this.exclusive(() => {
        if (!this.reserved(row)) throw changed();
        review?.verify();
        const verified = staged && this.stageFile(row, staged, false);
        if (!verified || verified.nlink !== 1) throw changed();
        const latest = this.read(row.path, create);
        if (latest.parent !== before.parent || latest.stamp !== before.stamp || !latest.data.equals(before.data)) throw changed();
        const stagedStat = lstatSync(tmp);
        if (!stagedStat.isFile() || stagedStat.nlink !== 1 || stamp(stagedStat) !== stamp(verified)) throw changed();
        if (create) linkSync(tmp, abs); // exclusive, no overwrite even if the name appeared
        else renameSync(tmp, abs);
        published = true;
        review?.committed();
        if (create) unlinkSync(tmp);
        staged = undefined;
      });
    } catch (err) {
      if (claimed && !published) this.release(row, before.stamp);
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Conflict("That name is in use. Choose another name.");
      if (!published && !(err instanceof HttpError)) {
        throw new Conflict("Could not safely save here. Check file permissions or choose another destination.");
      }
      throw err;
    } finally {
      if (staged) {
        try {
          if (this.stageFile(row, staged, true)) unlinkSync(tmp);
        } catch { /* Cleanup cannot justify a second write. */ }
      }
    }
    return this.confirmed(row, user);
  }
}
