/** Per-reader shortcuts. Contract 27. Paths are rechecked without opening an app or marking a note read. */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { APP_PAGE, appFolderOf, appListing, MANIFEST } from "./apps.ts";
import type { FileTrackerHook } from "./files.ts";
import { BadRequest, Conflict, NotFound } from "./http-errors.ts";
import { PAGE_EXT, within } from "./layout.ts";
import { checkRead, dirname, visibleName } from "./paths.ts";

const LIMIT = 8;

export class HomePins {
  private readonly db: DatabaseSync;
  private readonly root: string;
  private readonly hidden: () => string[];

  constructor(db: DatabaseSync, root: string, hidden: () => string[]) {
    this.db = db;
    this.root = root;
    this.hidden = hidden;
  }

  private eligible(path: string): boolean {
    try {
      if ((!PAGE_EXT.test(path) && !APP_PAGE.test(path)) || checkRead(this.root, path) !== path
        || !path.split("/").every(visibleName) || within(path, this.hidden())
        || !lstatSync(join(this.root, path)).isFile()) return false;
      if (PAGE_EXT.test(path)) return true;
      const folder = appFolderOf(this.root, dirname(path));
      return !!folder && !within(folder + "/" + MANIFEST, this.hidden())
        && appListing(this.root, folder)?.path === path;
    } catch { return false; }
  }

  private paths(userId: string): string[] {
    return (this.db.prepare("SELECT path FROM vault_home_pins WHERE user_id = ? ORDER BY seq DESC")
      .all(userId) as { path: string }[]).map(r => r.path);
  }

  list(userId: string): string[] {
    return this.paths(userId).filter(path => this.eligible(path));
  }

  set(userId: string, body: Record<string, unknown>): string[] {
    const { path, pinned } = body;
    if (typeof path !== "string" || !path || typeof pinned !== "boolean" || Object.keys(body).length !== 2) {
      throw new BadRequest("Choose a page and whether to pin it.");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const remove = this.db.prepare("DELETE FROM vault_home_pins WHERE user_id = ? AND path = ?");
      if (pinned) {
        if (!this.eligible(path)) throw new NotFound("This page is unavailable.");
        const paths = this.paths(userId);
        if (!paths.includes(path)) {
          let count = 0;
          for (const other of paths) {
            if (this.eligible(other)) count++;
            else remove.run(userId, other);
          }
          if (count >= LIMIT) throw new Conflict("Home has eight pins. Unpin one before adding another.");
          this.db.prepare("INSERT INTO vault_home_pins (user_id, path) VALUES (?, ?)").run(userId, path);
        }
      } else {
        remove.run(userId, path);
      }
      const pins = this.list(userId);
      this.db.exec("COMMIT");
      return pins;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** These hooks run inside the file index savepoint, including on folder moves. */
  readonly hook: FileTrackerHook = {
    name: "home pins",
    onDelete: path => { this.db.prepare("DELETE FROM vault_home_pins WHERE path = ?").run(path); },
    onMoved: (from, to) => {
      this.db.prepare("UPDATE OR REPLACE vault_home_pins SET path = ? WHERE path = ?").run(to, from);
    },
    onMovedFolder: (from, to) => {
      // Match literal prefixes, including %, _ and multi-byte folder names.
      this.db.prepare(`UPDATE OR REPLACE vault_home_pins SET path = ? || substr(path, length(?) + 1)
        WHERE substr(path, 1, length(?)) = ?`).run(to, from, from + "/", from + "/");
    },
  };
}
