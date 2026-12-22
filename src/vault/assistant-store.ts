/** Private connection state. No grant, code, draft or credential is synchronized with the notes. */
import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { VaultApp } from "./app.ts";
import { sha256 } from "./files.ts";
import { BadRequest, Conflict, Forbidden, NotFound } from "./http-errors.ts";
import { CALLBACKS } from "./assistant-wire.ts";
import type { VaultUser } from "./state.ts";

export type Client = "claude" | "grok";
export type Connection = {
  id: string; owner: string; client: Client; label: string; audience: string;
  state: "pending" | "linked" | "paused" | "expired" | "revoked";
  expires_at: number; link_until: number; quota: number; usage_day: number; used: number;
  last_read: number | null; generation: number;
};
export type Share = {
  id: string; connection_id: string; path: string; label: string; heading: number | null;
  capture: number; changes: number; revision: string; stamp: string; digest: string;
  secret: string; view_hash: string; obsolete: number;
};
export type Proposal = {
  id: string; connection_id: string; space_id: string; path: string; revision: string;
  request_hash: string; payload_hash: string; payload: string | null; summary: string;
  state: "pending" | "applying" | "saved" | "declined" | "cancelled" | "expired" | "outdated" | "reverted" | "uncertain";
  created_at: number; expires_at: number; reviewed: number; edited: number;
  undo_data: string | null; undo_until: number; undoing: number;
};

export const DAY = 86_400_000;
export const opaque = (n = 24) => randomBytes(n).toString("base64url");
export const unavailable = () => new NotFound("This item is unavailable.");
export const bad = () => new BadRequest("Check the connection details and try again.");
export function fields(body: Record<string, unknown>, required: string[], optional: string[] = []): void {
  if (!body || typeof body !== "object" || Array.isArray(body)
    || required.some(k => !Object.hasOwn(body, k))
    || Object.keys(body).some(k => !required.includes(k) && !optional.includes(k))) throw bad();
}
export function clean(raw: unknown, max: number): string {
  if (typeof raw !== "string" || raw.trim() !== raw || raw.length < 1 || (raw.length > max*2 || Array.from(raw).length > max)
    || /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(raw)) throw bad();
  return raw;
}
export function count(raw: unknown, max: number): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > max) throw bad();
  return raw;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS assistant_connections (
 id TEXT PRIMARY KEY, owner TEXT NOT NULL, client TEXT NOT NULL, label TEXT NOT NULL, audience TEXT NOT NULL,
 state TEXT NOT NULL, expires_at INTEGER NOT NULL, link_until INTEGER NOT NULL,
 link_hash TEXT UNIQUE, quota INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, usage_day INTEGER NOT NULL DEFAULT 0,
 last_read INTEGER, generation INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS assistant_by_owner ON assistant_connections(owner);
CREATE TABLE IF NOT EXISTS assistant_shares (
 id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES assistant_connections(id) ON DELETE CASCADE,
 path TEXT NOT NULL, label TEXT NOT NULL, heading INTEGER,
 capture INTEGER NOT NULL, changes INTEGER NOT NULL, revision TEXT NOT NULL, stamp TEXT NOT NULL,
 digest TEXT NOT NULL, secret TEXT NOT NULL, view_hash TEXT NOT NULL, obsolete INTEGER NOT NULL DEFAULT 0,
 UNIQUE(connection_id, path)
);
CREATE TABLE IF NOT EXISTS assistant_proposals (
 id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES assistant_connections(id) ON DELETE CASCADE,
 space_id TEXT NOT NULL, path TEXT NOT NULL, revision TEXT NOT NULL,
 request_hash TEXT NOT NULL, payload_hash TEXT NOT NULL, payload TEXT, summary TEXT NOT NULL,
 state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 reviewed INTEGER NOT NULL DEFAULT 0, edited INTEGER NOT NULL DEFAULT 0,
 undo_data TEXT, undo_until INTEGER NOT NULL DEFAULT 0, undoing INTEGER NOT NULL DEFAULT 0,
 UNIQUE(connection_id, request_hash)
);
CREATE INDEX IF NOT EXISTS assistant_proposals_file ON assistant_proposals(path,state);
CREATE TABLE IF NOT EXISTS assistant_approvals (
 proposal_id TEXT PRIMARY KEY REFERENCES assistant_proposals(id) ON DELETE CASCADE, receipt_hash TEXT NOT NULL
);
-- Preserve action receipts without storing abandoned text or the assistant's reason.
CREATE TRIGGER IF NOT EXISTS assistant_draft_ended
AFTER UPDATE OF state ON assistant_proposals
WHEN NEW.state IN ('declined','outdated','cancelled','expired','uncertain','reverted','saved')
BEGIN
  UPDATE assistant_proposals SET payload=NULL,
    summary=CASE NEW.state WHEN 'saved' THEN 'Approved change' WHEN 'reverted' THEN 'Reverted change'
      WHEN 'uncertain' THEN 'Check the original note' ELSE 'Closed suggestion' END
    WHERE id=NEW.id;
END;
CREATE TABLE IF NOT EXISTS assistant_audit (
 id INTEGER PRIMARY KEY, connection_id TEXT NOT NULL, at INTEGER NOT NULL,
 action TEXT NOT NULL, outcome TEXT NOT NULL, actor TEXT NOT NULL, proposal_id TEXT, version_hash TEXT
);
CREATE INDEX IF NOT EXISTS assistant_events ON assistant_audit(connection_id, at);
CREATE TABLE IF NOT EXISTS assistant_clients (
 id TEXT PRIMARY KEY, client TEXT NOT NULL, callback TEXT NOT NULL,
 connection_id TEXT UNIQUE NOT NULL REFERENCES assistant_connections(id) ON DELETE CASCADE, secret_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assistant_oauth (
 digest TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, connection_id TEXT NOT NULL,
 audience TEXT NOT NULL, expires_at INTEGER NOT NULL, challenge TEXT
);
CREATE INDEX IF NOT EXISTS assistant_oauth_by_connection ON assistant_oauth(connection_id);
CREATE TABLE IF NOT EXISTS assistant_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS assistant_trust (id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL);

-- Covers the HTTP app, the user CLI and an owner change by another live process.
-- The grant and the role change are committed or rolled back together.
CREATE TRIGGER IF NOT EXISTS assistant_owner_departed
AFTER UPDATE OF role,disabled_at ON vault_users
WHEN NEW.role <> 'owner' OR NEW.disabled_at IS NOT NULL
BEGIN
  INSERT INTO assistant_audit (connection_id,at,action,outcome,actor)
    SELECT id,CAST(unixepoch('subsec')*1000 AS INTEGER),'Owner access ended','revoked','system'
    FROM assistant_connections WHERE owner=NEW.user_id AND state IN ('pending','linked','paused');
  UPDATE assistant_connections SET state='revoked',link_hash=NULL,generation=generation+1
    WHERE owner=NEW.user_id AND state IN ('pending','linked','paused');
END;
CREATE TRIGGER IF NOT EXISTS assistant_grant_ended
AFTER UPDATE OF state ON assistant_connections
WHEN NEW.state IN ('revoked','expired','paused')
BEGIN
  UPDATE assistant_proposals SET state='cancelled',payload=NULL,summary='Cancelled suggestion'
    WHERE connection_id=NEW.id AND state='pending';
  DELETE FROM assistant_shares WHERE connection_id=NEW.id;
  DELETE FROM assistant_oauth WHERE connection_id=NEW.id AND (NEW.state!='paused' OR kind='access');
  DELETE FROM assistant_clients WHERE connection_id=NEW.id AND NEW.state!='paused';
END;
`;

export class AssistantStore {
  readonly app: VaultApp;
  readonly db: DatabaseSync;
  private address: string | null;
  private readonly checkConfig?: () => boolean;

  get endpoint(): string | null { return this.address; }
  private pruneAt = 0;

  constructor(app: VaultApp, trust?: {origin:string; fingerprint:string; check:()=>boolean}) {
    this.app = app;
    this.db = app.db;
    this.address = trust ? trust.origin + "/mcp" : null;
    this.checkConfig = trust?.check;
    this.db.exec(SCHEMA);
    this.reconcileTrust(trust?.fingerprint ?? "");
  }

  private reconcileTrust(fingerprint: string): void {
    this.exclusive(() => {
      const prior = this.db.prepare("SELECT fingerprint FROM assistant_trust WHERE id=1").get();
      if (prior?.fingerprint === fingerprint && fingerprint) return;
      const live = this.db.prepare("SELECT * FROM assistant_connections WHERE state IN ('pending','linked','paused')").all() as Connection[];
      for (const c of live) this.close(c,"revoked","Exchange trust ended",false);
      if (prior?.fingerprint !== fingerprint) {
        this.db.prepare("INSERT OR REPLACE INTO assistant_trust VALUES(1,?)").run(fingerprint);
      }
    });
  }

  /** Fail closed for the rest of this process, even if the file reappears. */
  trusted(): boolean {
    return !!this.address && !!this.checkConfig?.();
  }

  checkTrust(): boolean {
    if (!this.address) return false;
    if (this.trusted()) return true;
    this.reconcileTrust("");
    this.address = null;
    return false;
  }

  now(): number { return this.app.clock.now().getTime(); }

  exclusive<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = run();
      this.db.exec("COMMIT");
      return value;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }

  owner(id: string): VaultUser {
    const u = this.app.getUser(id);
    if (u?.role !== "owner" || u.disabled_at) throw new Forbidden("Only an active owner can manage connections.");
    return u;
  }

  notify(owner: string): void { this.app.bus.publish("today.changed", {}, { userId: owner }); }

  audit(c: Connection, action: string, outcome: string, owner = false, proposalId?: string, version?: string): void {
    this.db.prepare("INSERT INTO assistant_audit (connection_id,at,action,outcome,actor,proposal_id,version_hash) VALUES(?,?,?,?,?,?,?)")
      .run(c.id, this.now(), action, outcome, owner ? c.owner : c.client, proposalId ?? null, version ?? null);
  }

  /** Always check time, even when periodic data cleanup has not run. */
  byId(id: string): Connection | undefined {
    return this.db.prepare("SELECT * FROM assistant_connections WHERE id=?").get(id) as Connection | undefined;
  }

  all(owner: string): Connection[] {
    return this.db.prepare("SELECT * FROM assistant_connections WHERE owner=? ORDER BY rowid DESC").all(owner) as Connection[];
  }

  usable(c: Connection): boolean {
    const owner = this.app.getUser(c.owner);
    return !!this.endpoint && c.audience === this.endpoint && c.state === "linked" && this.now() < c.expires_at
      && owner?.role === "owner" && !owner.disabled_at;
  }

  owned(id: string, owner: string, active = true): Connection {
    const c = this.byId(id);
    if (!c || c.owner !== owner || (active && !this.usable(c))) throw unavailable();
    return c;
  }

  charge(c: Connection): void {
    const day = Math.floor(this.now() / DAY);
    const result = this.db.prepare(`UPDATE assistant_connections SET
      used=CASE WHEN usage_day=? THEN used+1 ELSE 1 END, usage_day=?
      WHERE id=? AND (usage_day<>? OR used<quota) AND state='linked' AND expires_at>?`)
      .run(day, day, c.id, day, this.now());
    if (!result.changes) throw new Conflict("The connection has reached its daily limit.");
  }

  shares(id: string): Share[] {
    return this.db.prepare("SELECT * FROM assistant_shares WHERE connection_id=? ORDER BY rowid DESC").all(id) as Share[];
  }

  /** Never revive earlier proposals, including on resume or a byte-identical restore. */
  expireDocument(path: string, id?: string): void {
    const scope = id ? " AND connection_id=?" : "";
    const args = id ? [path, id] : [path];
    this.db.prepare("UPDATE assistant_shares SET obsolete=1 WHERE path=? AND obsolete=0" + scope).run(...args);
    this.db.prepare("UPDATE assistant_proposals SET state='outdated',payload=NULL WHERE path=? AND state='pending'" + scope).run(...args);
  }

  close(c: Connection, state: "paused" | "revoked" | "expired", action: string, owner = true): void {
    this.db.prepare("UPDATE assistant_connections SET state=?,link_hash=NULL,generation=generation+1 WHERE id=?").run(state,c.id);
    this.audit(c, action, state, owner);
  }

  /** Called by the app tick and before owner requests. Access checks do not depend on this job. */
  prune(force = false): void {
    const now = this.now();
    if (!force && now < this.pruneAt) return;
    this.checkTrust();
    this.exclusive(() => {
      const inactive = this.db.prepare(`SELECT * FROM assistant_connections
        WHERE state IN ('pending','linked','paused') AND NOT EXISTS
        (SELECT 1 FROM vault_users WHERE user_id=assistant_connections.owner AND role='owner' AND disabled_at IS NULL)`).all() as Connection[];
      for (const c of inactive) this.close(c,"revoked","Owner access ended",false);
      const old = this.db.prepare("SELECT * FROM assistant_connections WHERE state IN ('linked','pending','paused') AND (expires_at<=? OR (state='pending' AND link_until<=?))")
        .all(now,now) as Connection[];
      for (const c of old) this.close(c,"expired","Expired",false);
      this.db.prepare("UPDATE assistant_proposals SET state='expired',payload=NULL WHERE state='pending' AND expires_at<=?").run(now);
      this.db.prepare("UPDATE assistant_proposals SET undo_data=NULL,payload=NULL WHERE state IN ('saved','reverted') AND undo_until<=?").run(now);
      this.db.prepare("DELETE FROM assistant_oauth WHERE expires_at<=?").run(now);
      this.db.prepare("DELETE FROM assistant_nonces WHERE expires_at<=?").run(now);
      this.db.prepare("DELETE FROM assistant_audit WHERE at<?").run(now-90*DAY);
      this.db.prepare("DELETE FROM assistant_proposals WHERE created_at<? AND state NOT IN ('pending','applying')").run(now-90*DAY);
      this.db.prepare("DELETE FROM assistant_connections WHERE state IN ('expired','revoked') AND expires_at<? AND id NOT IN (SELECT connection_id FROM assistant_proposals)").run(now-90*DAY);
    });
    this.pruneAt = now + 60_000;
  }

  admin(owner: string, op: string, body: Record<string,unknown>) {
    const now = this.now();
    const answer = this.exclusive(() => {
      this.owner(owner);
      if (op === "link") {
        fields(body, ["client","label","days","limit"]);
        const {client} = body;
        if (client !== "claude" && client !== "grok") throw bad();
        if (!this.endpoint) throw new Conflict("The connector address is not configured.");
        if (this.all(owner).filter(c => c.state !== "revoked" && c.state !== "expired").length >= 12) {
          throw new Conflict("Disconnect an unused account first.");
        }
        const id = opaque();
        const code = randomBytes(12).toString("hex").toUpperCase();
        const linkUntil = now + 600_000;
        this.db.prepare(`INSERT INTO assistant_connections
          (id,owner,client,label,audience,state,expires_at,link_until,link_hash,quota)
          VALUES(?,?,?,?,?,'pending',?,?,?,?)`)
          .run(id,owner,client,clean(body.label,60),this.endpoint,now+count(body.days,30)*DAY,linkUntil,sha256(code),count(body.limit,1000));
        const client_id = opaque(), client_secret = opaque(32);
        this.db.prepare("INSERT INTO assistant_clients (id,client,callback,connection_id,secret_hash) VALUES(?,?,?,?,?)")
          .run(client_id,client,CALLBACKS[client],id,sha256(client_secret));
        this.audit(this.byId(id)!, "Link requested","pending",true);
        return {id,client_id,client_secret,code:code.match(/.{4}/g)!.join("-"),expires_at:linkUntil,endpoint:this.endpoint};
      }
      if (op === "disconnect_all") {
        fields(body,[]);
        for (const c of this.all(owner)) if (c.state !== "revoked" && c.state !== "expired") this.close(c,"revoked","Disconnected all");
        return {ok:true};
      }
      fields(body,op === "renew" ? ["id","days","limit"] : ["id"]);
      const c = this.owned(clean(body.id,160),owner,false);
      if (op === "revoke") {
        if (c.state !== "revoked") this.close(c,"revoked","Disconnected");
      } else if (op === "pause" && this.usable(c)) {
        this.close(c,"paused","Paused");
      } else if (op === "resume" && c.state === "paused" && c.expires_at > now && c.audience === this.endpoint) {
        this.db.prepare("UPDATE assistant_connections SET state='linked',generation=generation+1 WHERE id=?").run(c.id);
        this.audit(c,"Resumed","Review sharing",true);
      } else if (op === "renew" && this.usable(c)) {
        const expires = now+count(body.days,30)*DAY;
        this.db.prepare("UPDATE assistant_connections SET expires_at=?,quota=?,generation=generation+1 WHERE id=?")
          .run(expires,count(body.limit,1000),c.id);
        // No resurrection of expired credentials. Keep evidence of a spent
        // refresh token for the lifetime of the connection it can revoke.
        this.db.prepare("UPDATE assistant_oauth SET expires_at=? WHERE connection_id=? AND kind IN ('refresh','used_refresh') AND expires_at>?")
          .run(expires,c.id,now);
        this.audit(c,"Access changed","Renewed",true);
      } else throw bad();
      return {ok:true};
    });
    this.notify(owner);
    return answer;
  }
}
