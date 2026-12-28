/**
 * The vault folder: the tree and file kinds (TECHNICAL.md §3). Read-only views of the disk.
 * Folders named like PARA roots are only sorted first in the tree; which folders have agents
 * is the layout's business (layout.ts).
 */
import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { extname, rootKindOf, visibleName, type RootKind } from "./paths.ts";

export type Roots = Partial<Record<RootKind, string>>;
export type FileKind = "page" | "image" | "svg" | "pdf" | "audio" | "video" | "text" | "app" | "other";
export type WalkOptions = {
  skipDir?: (rel: string) => boolean;
  fileFilter?: (name: string) => boolean;
  onUnreadableDir?: (rel: string, err: unknown) => void;
};

export type TreeNode = {
  name: string;
  path: string;
  type: "dir" | "file";
  kind?: FileKind;
  size?: number;
  mtime?: number;
  root?: RootKind;
  children?: TreeNode[];
};

const ROOT_ORDER: RootKind[] = ["inbox", "projects", "areas", "resources", "archive"];
const NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true });
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const AUDIO_EXTS = new Set([".mp3", ".m4a", ".wav", ".ogg", ".opus", ".flac", ".aac"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov"]);
const TEXT_EXTS = new Set([".txt", ".csv", ".json"]);
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Maximum number of parent folders for a visible vault file or folder (matches `depth > 12` at 72abe44). */
export const MAX_TREE_DEPTH = 13;

/**
 * Whether a vault-relative file path (and optional byte size) matches the inclusion rule of
 * `Vault.files()`: every segment is a visible name, not `.peers-tmp`, folder depth is at most
 * `MAX_TREE_DEPTH` (13), and size is at most `MAX_FILE_BYTES` (20 MB).
 */
export function isVisibleVaultFile(rel: string, size?: number): boolean {
  if (!rel || rel.endsWith(".peers-tmp")) return false;
  const parts = rel.split("/");
  if (parts.length - 1 > MAX_TREE_DEPTH) return false;
  for (const part of parts) {
    if (!part || !visibleName(part)) return false;
  }
  if (size !== undefined && size > MAX_FILE_BYTES) return false;
  return true;
}

export function kindOf(rel: string): FileKind {
  const ext = extname(rel);
  if (ext === ".md" || ext === ".markdown" || ext === ".org") return "page";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (ext === ".svg") return "svg";
  if (ext === ".pdf") return "pdf";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (ext === ".html" || ext === ".htm" || ext === ".openui") return "app";
  if (TEXT_EXTS.has(ext)) return "text";
  return "other";
}

export class Vault {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  /** Top-level folders that are PARA roots. First match in sort order wins. */
  roots(): Roots {
    const roots: Roots = {};
    for (const name of this.dirNames("")) {
      const kind = rootKindOf(name);
      if (kind && !roots[kind]) roots[kind] = name;
    }
    return roots;
  }

  /** Visible, non-link child folders of a folder. */
  dirNames(rel: string): string[] {
    let entries;
    try {
      entries = readdirSync(join(this.root, rel), { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && visibleName(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  }

  isDir(rel: string): boolean {
    try {
      const st = lstatSync(join(this.root, rel));
      return st.isDirectory() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  }

  isFile(rel: string): boolean {
    try {
      const st = lstatSync(join(this.root, rel));
      return st.isFile();
    } catch {
      return false;
    }
  }

  /** The whole visible tree. Links, dot entries and oversized files are left out. */
  tree(opts?: WalkOptions): TreeNode {
    const skipDir = opts?.skipDir;
    const onUnreadableDir = opts?.onUnreadableDir;
    const walk = (rel: string, depth: number): TreeNode[] => {
      let entries;
      try {
        entries = readdirSync(join(this.root, rel), { withFileTypes: true });
      } catch (err) {
        onUnreadableDir?.(rel, err);
        return [];
      }
      const rootOf = depth === 0 ? new Map<string, RootKind>() : undefined;
      if (rootOf) {
        const claimed = new Set<RootKind>();
        const topDirs = entries
          .filter((e) => e.isDirectory() && !e.isSymbolicLink() && visibleName(e.name))
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b));
        for (const name of topDirs) {
          const kind = rootKindOf(name);
          if (kind && !claimed.has(kind)) {
            claimed.add(kind);
            rootOf.set(name, kind);
          }
        }
      }
      const nodes: TreeNode[] = [];
      for (const e of entries) {
        if (!visibleName(e.name) || e.isSymbolicLink()) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (depth + 1 > MAX_TREE_DEPTH || skipDir?.(path)) continue;
          const root = rootOf?.get(e.name);
          nodes.push({
            name: e.name, path, type: "dir",
            ...(root ? { root } : {}),
            children: walk(path, depth + 1),
          });
        } else if (e.isFile()) {
          if (e.name.endsWith(".peers-tmp")) continue;
          let st;
          try { st = statSync(join(this.root, path)); } catch { continue; }
          if (st.size > MAX_FILE_BYTES) continue;
          nodes.push({ name: e.name, path, type: "file", kind: kindOf(path), size: st.size, mtime: st.mtimeMs });
        }
      }
      nodes.sort((a, b) => {
        if (depth === 0) {
          const ra = a.root ? ROOT_ORDER.indexOf(a.root) : 99;
          const rb = b.root ? ROOT_ORDER.indexOf(b.root) : 99;
          if (ra !== rb) return ra - rb;
        }
        if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
        return NAME_COLLATOR.compare(a.name, b.name);
      });
      return nodes;
    };
    return { name: "", path: "", type: "dir", children: walk("", 0) };
  }

  /** Every visible file path, for scans. Avoids tree-node allocations and collator sorting. */
  files(opts?: WalkOptions): { path: string; size: number; mtime: number }[] {
    const skipDir = opts?.skipDir;
    const fileFilter = opts?.fileFilter;
    const onUnreadableDir = opts?.onUnreadableDir;
    const out: { path: string; size: number; mtime: number }[] = [];
    const walk = (rel: string, depth: number): void => {
      let entries;
      try {
        entries = readdirSync(join(this.root, rel), { withFileTypes: true });
      } catch (err) {
        onUnreadableDir?.(rel, err);
        return;
      }
      for (const e of entries) {
        if (!visibleName(e.name) || e.isSymbolicLink()) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (depth + 1 > MAX_TREE_DEPTH || skipDir?.(path)) continue;
          walk(path, depth + 1);
        } else if (e.isFile()) {
          if (e.name.endsWith(".peers-tmp")) continue;
          if (fileFilter && !fileFilter(e.name)) continue;
          let st;
          try { st = statSync(join(this.root, path)); } catch { continue; }
          if (st.size > MAX_FILE_BYTES) continue;
          out.push({ path, size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    walk("", 0);
    return out;
  }
}
