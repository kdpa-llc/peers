import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const TIMEOUT = 10_000;
const BUDGET_PATH = "Areas/Finances/Budget 2026.md";
const ENTRY_PATH = "Areas/Finances/Space/index.html";

async function readFixture(page, path, timeout) {
  const response = await page.request.get(new URL(path, page.url()).href, { timeout });
  try {
    return { http: response.status(), data: response.ok() ? await response.json() : null };
  } finally {
    await response.dispose();
  }
}

async function waitForFixture(label, sample, ready) {
  const deadline = performance.now() + TIMEOUT;
  let last = null;
  let failure;
  try {
    for (let remaining; (remaining = deadline - performance.now()) > 0;) {
      last = await sample(Math.max(1, remaining));
      if (performance.now() >= deadline) break;
      if (ready(last)) return;
      await delay(Math.min(50, Math.max(0, deadline - performance.now())));
    }
  } catch (cause) {
    failure = cause;
  }
  const summary = `${label} (last response ${JSON.stringify(last)})`;
  if (failure && failure.name !== "TimeoutError") {
    throw new Error(`Could not read ${summary}`, { cause: failure });
  }
  throw new Error(`Timed out after ${TIMEOUT} ms waiting for ${summary}`, { cause: failure });
}

async function writeIndexedFile(page, root, path, content) {
  const file = join(root, path);
  if (readFileSync(file, "utf8") === content) return;
  const url = `/api/file?path=${encodeURIComponent(path)}`;
  const before = await readFixture(page, url, TIMEOUT);
  if (!before.data?.updated_at) throw new Error(`Could not read the indexed date for ${path}: HTTP ${before.http}`);
  const hash = createHash("sha256").update(content).digest("hex");
  writeFileSync(file, content);
  await waitForFixture(`${path} to be indexed`, async (timeout) => {
    const { http, data } = await readFixture(page, url, timeout);
    return { http, updatedAt: data?.updated_at, hash: data?.hash };
  }, (file) => file.hash === hash && file.updatedAt > before.data.updated_at);
}

export function financesFixture(root, botId) {
  const budget = readFileSync(join(root, BUDGET_PATH), "utf8");
  const entry = readFileSync(join(root, ENTRY_PATH), "utf8");
  const broken = entry.replace(/\sdata-from="Areas\/Finances\/Budget 2026\.md#Kitchen fund"/, "");
  if (broken === entry) throw new Error("Failed to create the broken Finances space fixture");
  const url = `/api/bots/${encodeURIComponent(botId)}/space`;
  const read = async (page, timeout = TIMEOUT) => {
    const { http, data } = await readFixture(page, url, timeout);
    const check = data?.check;
    return { http, ok: check?.ok ?? null, builtAt: check?.built_at ?? null,
      stale: check?.cards?.filter((card) => card.stale).map((card) => card.id) ?? [],
      problems: check?.problems?.map((problem) => problem.code) ?? [] };
  };
  const set = async (page, kind) => {
    const now = Date.now();
    const html = `${kind === "problems" ? broken : entry}\n<!-- Finances fixture ${kind} ${now} -->\n`;
    // The API compares indexed update dates. Finish indexing the older file
    // before writing the newer one so the watcher cannot reverse their order.
    if (kind === "stale") {
      await writeIndexedFile(page, root, ENTRY_PATH, html);
      await writeIndexedFile(page, root, BUDGET_PATH, `${budget}\n- Finances stale check ${now}\n`);
    } else {
      await writeIndexedFile(page, root, BUDGET_PATH, budget);
      await writeIndexedFile(page, root, ENTRY_PATH, html);
    }
    await waitForFixture(`the Finances space check to report ${kind}`, (timeout) => read(page, timeout), (check) => {
      if (kind === "fresh") return check.ok === true && check.stale.length === 0;
      if (kind === "stale") return check.ok === true && check.stale.length > 0;
      return check.ok === false && check.problems.length > 0;
    });
  };
  return { read, set };
}
