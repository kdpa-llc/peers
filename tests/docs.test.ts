import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW = "https://raw.githubusercontent.com/kdpa-llc/peers/main/";

/** The text without code, where a bracket is not a link. */
const prose = (text: string): string => text.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, "").replace(/`[^`\n]*`/g, "code");

/** The anchors GitHub gives to a page's headings. */
function anchors(text: string): Set<string> {
  const seen = new Map<string, number>();
  const found = new Set<string>();
  for (const [, heading] of text.replace(/^[ \t]*```[\s\S]*?^[ \t]*```/gm, "").matchAll(/^#{1,6}\s+(.+?)\s*$/gm)) {
    const slug = heading!.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replace(/ /g, "-");
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    found.add(count ? `${slug}-${count}` : slug);
  }
  return found;
}

test("every page a reader can reach from the README and the other root documents has working links", () => {
  const broken: string[] = [];
  const queue = readdirSync(root).filter((name) => name.endsWith(".md")).map((name) => join(root, name));
  const visited = new Set(queue);
  for (const page of queue) {
    const text = prose(readFileSync(page, "utf8"));
    const targets = [
      ...[...text.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((match) => match[1]!),
      ...[...text.matchAll(/^\[[^\]]+\]:\s+(\S+)/gm)].map((match) => match[1]!),
      ...[...text.matchAll(/(?:src|srcset|href)="([^"]+)"/g)].map((match) => match[1]!),
    ];
    for (const target of targets) {
      const local = target.startsWith(RAW) ? join(root, target.slice(RAW.length)) : null;
      if (!local && /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [path = "", anchor] = target.split("#");
      const file = local ?? (path ? resolve(dirname(page), decodeURI(path)) : page);
      if (!existsSync(file)) { broken.push(`${relative(root, page)}: ${target}`); continue; }
      if (!file.endsWith(".md") || !statSync(file).isFile()) continue;
      if (anchor && !anchors(readFileSync(file, "utf8")).has(decodeURIComponent(anchor))) {
        broken.push(`${relative(root, page)}: ${target} (no such heading)`);
      }
      if (!visited.has(file)) { visited.add(file); queue.push(file); }
    }
  }
  assert.deepEqual(broken, []);
  assert.ok(visited.has(join(root, "docs/adr/0001-a-notes-vault-with-agents.md")), "the decision records are reachable");
});

test("the documentation index lists every decision record once", () => {
  const index = readFileSync(join(root, "docs/README.md"), "utf8");
  const listed = [...index.matchAll(/\]\(adr\/([^)]+)\)/g)].map((match) => match[1]!).sort();
  assert.deepEqual(listed, readdirSync(join(root, "docs/adr")).filter((name) => name.endsWith(".md")).sort());
});

test("the README names every reference it uses and uses every one it names", () => {
  const text = prose(readFileSync(join(root, "README.md"), "utf8"));
  const named = new Set([...text.matchAll(/^\[([^\]]+)\]:/gm)].map((match) => match[1]!));
  const used = new Set([...text.matchAll(/\]\[([^\]]+)\]/g)].map((match) => match[1]!));
  assert.deepEqual([...used].filter((name) => !named.has(name)), []);
  assert.deepEqual([...named].filter((name) => !used.has(name)), []);
});
