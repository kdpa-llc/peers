/**
 * Question evidence and delivery receipts (ADR 0042, contract 18). The agent
 * can suggest a locator. Only the vault can supply a verified excerpt.
 */
import type { DatabaseSync } from "node:sqlite";
import type { BotEngine } from "./engine.ts";
import { sha256 } from "./files.ts";
import { PAGE_EXT, within, type Layout } from "./layout.ts";
import type { QuestionContext, QuestionSource } from "./messages.ts";
import { checkRead, readVaultFileNoFollow } from "./paths.ts";
import { isVisibleVaultFile, MAX_TREE_DEPTH } from "./vault.ts";

type Env = { root: string; db: DatabaseSync; engine: BotEngine; layout: () => Layout; now: () => Date };
type Answer = {
  thread_id: string; question_id: string; message_id: string; choice: string; client_key: string;
  user_id: string; delivered: number; created_at: string; watch_path: string | null; before_hash: string | null;
};
type Reference = { ref_hash: string; version: string | null };
type Visible = { path: string; data: Buffer; hash: string };
type Source =
  | { state: "unavailable" }
  | { state: "changed" | "unlocated"; path: string }
  | { state: "verified"; path: string; line: number; quote: string; version: string };

export class Decisions {
  private readonly env: Env;
  constructor(env: Env) { this.env = env; }

  private read(path: string): Visible | undefined {
    const { root, layout } = this.env;
    try {
      if (checkRead(root, path) !== path || !isVisibleVaultFile(path) || !PAGE_EXT.test(path)
        || path.split("/").length > MAX_TREE_DEPTH + 1 || within(path, layout().hidden)) return;
      const file = readVaultFileNoFollow(root, path, { maxBytes: 2 * 1024 * 1024 });
      if (file && file.stat.nlink === 1 && !file.data.includes(0)) return { path, data: file.data, hash: sha256(file.data) };
    } catch { /* A missing, restricted or replaced file never discloses its old contents. */ }
    return;
  }

  /** Preserve the version first observed, including absence. Reloading a question must not rebind it. */
  remember(thread: string, question: string, context?: QuestionContext): void {
    if (!context?.sources) return;
    const insert = this.env.db.prepare(
      "INSERT OR IGNORE INTO vault_evidence(thread_id, question_id, slot, ref_hash, version) VALUES (?, ?, ?, ?, ?)",
    );
    context.sources.forEach((source, slot) => {
      if (this.reference(thread, question, slot)) return;
      insert.run(thread, question, slot, sha256(JSON.stringify(source)), this.read(source.path)?.hash ?? null);
    });
  }

  private reference(thread: string, question: string, slot: number): Reference | undefined {
    return this.env.db.prepare("SELECT ref_hash, version FROM vault_evidence WHERE thread_id=? AND question_id=? AND slot=?")
      .get(thread, question, slot) as Reference | undefined;
  }

  sources(thread: string, question: string, context?: QuestionContext): Source[] {
    return (context?.sources ?? []).map((source: QuestionSource, slot): Source => {
      const saved = this.reference(thread, question, slot);
      const page = this.read(source.path);
      if (!saved || !page || saved.ref_hash !== sha256(JSON.stringify(source))) return { state: "unavailable" };
      if (saved.version !== page.hash) return { state: "changed", path: page.path };
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(page.data); }
      catch { return { state: "unavailable" }; }
      const { quote, line } = source;
      const pos = text.indexOf(quote);
      const located = line === undefined
        ? (pos >= 0 && text.lastIndexOf(quote) === pos ? text.slice(0, pos).split(/\r?\n/).length : undefined)
        : (text.split(/\r?\n/)[line - 1]?.includes(quote) ? line : undefined);
      if (!located) return { state: "unlocated", path: page.path };
      return { state: "verified", path: page.path, quote, line: located, version: page.hash };
    });
  }

  private answer(thread: string, question: string): Answer | undefined {
    return this.env.db.prepare("SELECT * FROM vault_answers WHERE thread_id=? AND question_id=?")
      .get(thread, question) as Answer | undefined;
  }

  claimed(thread: string, question: string): boolean {
    return !!this.answer(thread, question);
  }

  /** Called at the dispatch boundary, after the last asynchronous step before the send. */
  claim(args: {
    thread: string; question: string; message: string; user: string; key: string; choice: string; watch?: string;
  }): boolean {
    const before = args.watch && this.read(args.watch);
    return !!this.env.db.prepare(
      `INSERT OR IGNORE INTO vault_answers
        (thread_id,question_id,message_id,user_id,client_key,choice,watch_path,before_hash,created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(args.thread, args.question, args.message, args.user, args.key, args.choice,
      before ? before.path : null, before ? before.hash : null, this.env.now().toISOString()).changes;
  }

  /** Only the original, explicitly refused dispatch can release its unconfirmed reservation. */
  release(thread: string, question: string, message: string): boolean {
    return !!this.env.db.prepare(
      "DELETE FROM vault_answers WHERE thread_id=? AND question_id=? AND message_id=? AND delivered=0",
    ).run(thread, question, message).changes;
  }

  replay(thread: string, question: string, user: string, key: string, choice: string): boolean {
    const row = this.answer(thread, question);
    return !!key && row?.user_id === user && row.client_key === key && row.choice === choice && !!row.delivered;
  }

  confirm(thread: string, question: string, message: string): void {
    this.env.db.prepare("UPDATE vault_answers SET delivered=1 WHERE thread_id=? AND question_id=? AND message_id=?")
      .run(thread, question, message);
  }

  /** A matching user message id is proof after transport loss. Equal text, a later reply or a 409 is not. */
  async reconcile(thread: string, question: string): Promise<void> {
    const row = this.answer(thread, question);
    if (!row || row.delivered) return;
    try {
      const messages = await this.env.engine.messages(thread);
      if (messages.some((m) => m.role === "user" && m.id === row.message_id && !m.streaming)) {
        this.confirm(thread, question, row.message_id);
      }
    } catch { /* Still unknown, never retry the send. */ }
  }

  private receipt(row: Answer) {
    const current = row.delivered && row.watch_path ? this.read(row.watch_path) : undefined;
    return {
      thread_id: row.thread_id, message_id: row.question_id, at: row.created_at,
      state: row.delivered ? "sent" as const : "unknown" as const,
      ...(row.delivered ? { choice: row.choice } : {}),
      ...(current && row.before_hash && current.hash !== row.before_hash
        ? { change: { path: current.path, from_hash: row.before_hash, hash: current.hash } } : {}),
    };
  }

  /** Check permissions immediately before projecting any row, including after reconciliation. */
  outcome(thread: string, question: string, user: string, key: string) {
    const row = this.answer(thread, question);
    if (!row) return;
    if (row.user_id === user && (!key || key === row.client_key)) return this.receipt(row);
    return { state: row.delivered ? "already-answered" as const : "unknown" as const };
  }

  recent(user: string, visible: ReadonlySet<string>) {
    const rows = this.env.db.prepare(
      "SELECT * FROM vault_answers WHERE user_id=? ORDER BY created_at DESC LIMIT 12",
    ).all(user) as Answer[];
    return rows.filter((row) => visible.has(row.thread_id)).slice(0, 5).map((row) => this.receipt(row));
  }
}
