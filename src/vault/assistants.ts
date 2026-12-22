/** The device-authenticated control plane. Nothing here is registered as an MCP tool. */
import type { VaultApp } from "./app.ts";
import { sha256 } from "./files.ts";
import { AssistantBridge, bridgeConfig } from "./assistant-bridge.ts";
import { AssistantProposals } from "./assistant-proposals.ts";
import { AssistantShares } from "./assistant-shares.ts";
import { AssistantStore, DAY, unavailable, type Share } from "./assistant-store.ts";
import { AssistantTools } from "./assistant-tools.ts";

export class Assistants {
  readonly store: AssistantStore;
  readonly shares: AssistantShares;
  readonly proposals: AssistantProposals;
  readonly bridge?: AssistantBridge;

  constructor(app: VaultApp, exchange = false) {
    const readConfig = () => {
      const config = exchange ? bridgeConfig(app.stateDir) : undefined;
      if (!config) return;
      if (app.settings.origin) {
        try {
          const owner = new URL(app.settings.origin);
          if (owner.protocol !== "https:" || owner.hostname === new URL(config.origin).hostname) return;
        } catch { return; }
      }
      return config;
    };
    const config = readConfig();
    this.store = new AssistantStore(app,config && {
      origin:config.origin,
      fingerprint:sha256(JSON.stringify([app.vaultId,config.origin,config.key.export({type:"spki",format:"der"}).toString("base64")])),
      check:() => {
        const next = readConfig();
        return next?.origin === config.origin && config.key.equals(next.key);
      },
    });
    this.shares = new AssistantShares(this.store);
    this.proposals = new AssistantProposals(this.store,this.shares);
    if (config) this.bridge = new AssistantBridge(this.store,new AssistantTools(this.store,this.shares,this.proposals),config);
  }

  /** A temporary layout restriction or trigger change cannot revive a grant
   * when reversed. Avoid a broad scan on normal vaults and file changes. */
  revalidate(path?: string): void {
    const {store,shares} = this;
    if (!store.endpoint) return;
    const rows = store.db.prepare("SELECT * FROM assistant_shares WHERE obsolete=0" + (path ? " AND path=?" : ""))
      .all(...(path ? [path] : [])) as Share[];
    const owners = new Set<string>();
    for (const s of rows) {
      if (shares.current(s,!!(s.capture || s.changes))) continue;
      store.expireDocument(s.path,s.connection_id);
      const c = store.byId(s.connection_id);
      if (c) owners.add(c.owner);
    }
    for (const id of owners) store.notify(id);
  }

  list(owner: string) {
    const {store} = this;
    store.owner(owner);
    store.prune(true);
    const today = Math.floor(store.now()/DAY);
    const connections = store.all(owner).map(c=>({
      id:c.id,client:c.client,label:c.label,state:c.state,expires_at:c.expires_at,
      used:today===c.usage_day ? c.used : 0,limit:c.quota,last_read:c.last_read ?? undefined,
      shares:store.shares(c.id).map(s=>{
        const current = store.usable(c) && this.shares.current(s);
        if (!current && !s.obsolete) store.expireDocument(s.path,c.id);
        return {id:s.id,path:s.path,label:s.label,heading:s.heading ?? undefined,
          state:current ? "current" : "outdated",capture:!!s.capture,changes:!!s.changes};
      }),
    }));
    const activity = store.db.prepare(`SELECT CAST(a.id AS TEXT) id,a.connection_id,a.at,a.action,a.outcome
      FROM assistant_audit a JOIN assistant_connections c ON a.connection_id=c.id
      WHERE c.owner=? ORDER BY a.id DESC LIMIT 100`).all(owner);
    return {endpoint:store.endpoint,connections,proposals:this.proposals.list(owner),activity};
  }

  admin(owner: string, op: string, body: Record<string,unknown>, authorize: () => void) {
    authorize();
    this.store.owner(owner);
    if (op === "inspect") return this.shares.inspect(body);
    this.store.checkTrust();
    this.store.prune();
    switch (op) {
      case "link": case "renew": case "pause": case "resume": case "revoke": case "disconnect_all":
        return this.store.admin(owner,op,body);
      case "preview": case "share": case "unshare":
        return this.shares.admin(owner,op,body);
      case "review": case "apply": case "decline": case "undo":
        return this.proposals.admin(owner,op,body,authorize);
      default: throw unavailable();
    }
  }
}
