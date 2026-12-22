import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyTaskAction } from "../src/vault/task-actions.ts";
import type { OrgDateEdit } from "../src/vault/agenda.ts";
import { sha256 } from "../src/vault/files.ts";
import { VaultServer } from "../src/vault/server.ts";
import { makeVault } from "./helpers.ts";

const path = "Projects/Alpha/Plan.org";
const title = "Read draft";
const heading = "* NEXT " + title;
const scheduled = "SCHEDULED: <2026-12-14 Mon 10:15-11:45 ++2w/4w>";
const deadline = "DEADLINE:\t<2026-12-16 Wed -2d>";
const closed = "CLOSED: [2026-10-06 Tue 09:30]";
const drawer = ":PROPERTIES:\n:TID: R24\n:END:";
const next = "\n** TODO Check footnotes\nDEADLINE: <2026-12-11 Fri>\n";
const original = heading + "\n" + scheduled + "   " + deadline + "\n" + drawer + next;
const value = "2026-12-17";

function change(source: string, dates: OrgDateEdit, line = 1) {
  return applyTaskAction(source, path, { action: "dates", title, line, dates });
}
function changed(source: string, dates: OrgDateEdit) {
  const result = change(source, dates);
  if (!result.ok) assert.fail(result.message);
  assert.equal(result.changed, source !== result.text);
  return result.text;
}

test("#30 editing one field retains the other time, warnings, repeaters, drawers and exact bytes", () => {
  for (const separator of ["   ", "\t", "\n", "\n" + drawer + "\n"]) {
    for (const parts of [[scheduled, deadline], [deadline, scheduled]]) {
      const input = heading + "\n  " + parts.join(separator) + next;
      for (const source of [input, input.trimEnd(), input.replaceAll("\n", "\r\n")]) {
        const later = source.replace("14 Mon", "17 Thu");
        const sooner = source.replace("16 Wed", "15 Tue");
        assert.equal(changed(source, { scheduled: value }), later);
        assert.equal(changed(source, { deadline: "2026-12-15" }), sooner);
        assert.equal(changed(source, { scheduled: value, deadline: "2026-12-15" }), later.replace("16 Wed", "15 Tue"));
        assert.equal(changed(source, { scheduled: "2026-12-14" }), source);
      }
    }
  }
});

test("#30 only explicit null removes a stamp, including split planning and inactive days", () => {
  assert.equal(changed(original, { scheduled: null }), original.replace(scheduled + "   ", ""));
  assert.equal(changed(original, { deadline: null }), original.replace("   " + deadline, ""));
  assert.equal(changed(original, { deadline: null, scheduled: null }), heading + "\n" + drawer + next);
  const input = heading + "\n  " + scheduled + "  " + closed + "\t" + deadline + "  " + next;
  assert.equal(changed(input, { scheduled: null, deadline: null }), heading + "\n  " + closed + "  " + next);
  const separate = heading + "\n" + closed + "\n" + drawer + "\n" + deadline;
  assert.equal(changed(separate, { deadline: null }), heading + "\n" + closed + "\n" + drawer);
  const inactive = heading + "\nSCHEDULED: [2026-12-16 Wed 10:00]";
  assert.equal(changed(inactive, { scheduled: value }), inactive.replace("16 Wed", "17 Thu"));
  assert.equal(changed(heading, { deadline: null }), heading);
});

test("#30 add one or both dates without relocating existing metadata", () => {
  const line = "SCHEDULED: <2026-12-17 Thu> DEADLINE: <2026-12-19 Sat>";
  const undated = heading + "\n" + drawer + next;
  assert.equal(changed(undated, { deadline: "2026-12-19", scheduled: value }), heading + "\n" + line + "\n" + drawer + next);
  assert.equal(changed(heading, { deadline: "2028-02-29" }), heading + "\nDEADLINE: <2028-02-29 Tue>");
  const due = heading + "\n  " + deadline;
  assert.equal(changed(due, { deadline: null, scheduled: value }), heading + "\n  SCHEDULED: <2026-12-17 Thu>");
  assert.equal(changed(due, { scheduled: value }), due + " SCHEDULED: <2026-12-17 Thu>");
  const multi = heading + "\n" + closed + "\n" + deadline + next;
  assert.equal(changed(multi, { scheduled: value, deadline: null }), heading + "\n" + closed + " SCHEDULED: <2026-12-17 Thu>" + next);
});

test("#30 never retarget a line, rewrite partial dates, or change a checkbox or closed heading", () => {
  for (const raw of [undefined, true, "bad", {}, [], { off: true }, { deadline: "" },
    { scheduled: value, deadline: "2026-02-29" }, { scheduled: 2026 }, { scheduled: " " + value }]) {
    assert.equal(change(original, raw as OrgDateEdit).ok, false);
  }
  for (const raw of [
    "- [ ] " + title, "* DONE " + title, "\n" + original,
    heading + "\n" + scheduled + "\n" + scheduled, heading + "\n" + deadline + " explanation",
    heading + "\n" + deadline + "--<2026-12-17 Thu>", heading + "\nDEADLINE: <2026-12-16 Wed]",
    heading + "\nSCHEDULED: <2026-02-29 Sun>", heading + "\nDEADLINE: <tomorrow>",
    heading + "\r\n" + deadline + next,
  ]) assert.equal(change(raw, { scheduled: value }).ok, false, raw);
});

test("#30 API requires one reviewed hash, refuses ambiguous inputs, retains guarded Undo and rejects stale edits", async () => {
  const fx = await makeVault({ files: { [path]: original } });
  const server = new VaultServer(fx.app, { port: 0 });
  const url = "http://127.0.0.1:" + await server.listen();
  const src = join(fx.root, path);
  let cookie = "";
  const post = (where: string, body: unknown) => fetch(url + where, {
    method: "POST", headers: { "content-type": "application/json", "x-peers": "1", cookie },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const endpoint = "/api/tasks/action";
  const hash = sha256(Buffer.from(original));
  const input = { rooms: true, path, line: 1, title, action: "dates", dates: { scheduled: value }, expect_hashes: { [path]: hash } };
  try {
    assert.equal((await post(endpoint, input)).status, 401);
    const res = await post("/api/pair", { code: server.createPairingCode(fx.app.primaryOwnerId), name: "Phone" });
    cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    for (const patch of [{ rooms: false }, { force: true }, { date: null }, { expect_hashes: {} },
      { expect_hashes: undefined }, { expect_hashes: { "Other.org": hash } },
      { expect_hashes: { [path]: hash, "Other.org": hash } }, { dates: { scheduled: value, deadline: "2026-09-31" } }]) {
      assert.equal((await post(endpoint, { ...input, ...patch })).status, 400);
    }
    assert.equal((await post("/api/tasks/batch", { ...input, items: [{ path, line: 1, title }] })).status, 400);
    assert.equal(readFileSync(src, "utf8"), original);
    const result = await post(endpoint, input);
    assert.equal(result.status, 200);
    const body = await result.json() as { previous_version?: number; hash: string };
    assert.equal(typeof body.previous_version, "number");
    assert.equal(readFileSync(src, "utf8"), original.replace("14 Mon", "17 Thu"));
    assert.equal((await post(endpoint, input)).status, 409);
    const replacement = original + "Hand edit\n";
    writeFileSync(src, replacement);
    assert.equal((await post(endpoint, { ...input, expect_hashes: { [path]: body.hash } })).status, 409);
    assert.equal(readFileSync(src, "utf8"), replacement);
  } finally {
    await server.close();
    await fx.close();
  }
});
