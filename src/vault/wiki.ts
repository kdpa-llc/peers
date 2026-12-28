/** Fast Obsidian-style wikilink lookup built once from a list of vault file paths. */
export class WikiIndex {
  readonly key: string;
  private readonly exact: Set<string>;
  private readonly byBase: Map<string, string[]>;

  constructor(files: readonly string[]) {
    this.exact = new Set(files);
    this.byBase = new Map();
    const sorted = [...files].sort();
    this.key = sorted.join("\n");
    for (const f of sorted) {
      const base = (f.split("/").pop() ?? f).toLowerCase();
      let list = this.byBase.get(base);
      if (!list) {
        list = [];
        this.byBase.set(base, list);
      }
      list.push(f);
    }
  }

  has(path: string): boolean {
    return this.exact.has(path);
  }

  /** Keep existing exact and .md destinations, then try other note formats (#39). */
  resolve(target: string, fromPath?: string): string | undefined {
    const name = target.trim().replace(/^\/+/, "");
    if (!name) return undefined;
    const dir = fromPath?.slice(0, fromPath.lastIndexOf("/") + 1) ?? "";
    const path = this.match([name, name + ".md"], dir);
    if (path || /\.[a-z][a-z0-9]{0,8}$/i.test(name)) return path;
    return this.match([name + ".org", name + ".markdown"], dir);
  }

  private match(candidates: readonly string[], dir: string): string | undefined {
    if (dir) for (const name of candidates) if (this.exact.has(dir + name)) return dir + name;
    for (const name of candidates) if (this.exact.has(name)) return name;
    let best: string | undefined;
    for (const name of candidates) {
      const suffix = name.toLowerCase();
      const base = suffix.slice(suffix.lastIndexOf("/") + 1);
      for (const path of this.byBase.get(base) ?? []) {
        const lower = path.toLowerCase();
        if (lower !== suffix && !lower.endsWith("/" + suffix)) continue;
        if (!best || path.length < best.length || (path.length === best.length && path.localeCompare(best) < 0)) best = path;
      }
    }
    return best;
  }

  resolverFor(fromPath?: string): (name: string) => string | undefined {
    return (name: string) => this.resolve(name, fromPath);
  }
}
