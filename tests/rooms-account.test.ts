/** Rooms account trial (SPEC §7): pairing input, sections by role, usage you can verify. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  accountLine, agentTokens, combineUsage, completedRunsLabel, initialOf, pairCodeFrom, pairFailureCopy, pairFailureKind,
  sectionFromAnchor, settingsSections, themeLabel, tokensSentence, TRIAL_RELOAD_WARNING, usageScopeLine, vaultDayLabel,
} from "../web/lib/rooms-account.ts";

test("the pairing field takes a typed code, a spaced or dashed code, or a whole pairing link", () => {
  assert.equal(pairCodeFrom("abc234"), "ABC234");
  assert.equal(pairCodeFrom("  ABC 234 "), "ABC234");
  assert.equal(pairCodeFrom("abc-234"), "ABC234");
  assert.equal(pairCodeFrom("http://127.0.0.1:4777/?pair=XYZ789"), "XYZ789");
  assert.equal(pairCodeFrom("https://vault.example/?rooms=all&pair=xyz789#/"), "XYZ789");
  assert.equal(pairCodeFrom(""), "");
  assert.equal(pairCodeFrom("ABC23"), "", "too short");
  assert.equal(pairCodeFrom("ABC2345"), "", "too long");
  assert.equal(pairCodeFrom("https://vault.example/?pair="), "");
});

test("a failed code gets a generic next step that never repeats the code or guesses why", () => {
  const code = "QW7RT9";
  for (const kind of ["code", "network", "server"] as const) {
    const copy = pairFailureCopy(kind);
    const all = `${copy.title} ${copy.text} ${copy.action}`;
    assert(!all.includes(code));
    assert.doesNotMatch(all, /expired|already used|someone|run out/i, "a single response cannot say why");
    assert(copy.action.length > 0);
  }
  assert.equal(pairFailureCopy("code").text, "That code didn’t work. Check the vault address and ask its owner for a fresh code.");
  assert.equal(pairFailureCopy("code").action, "Enter a new code");
  assert.match(pairFailureCopy("network").text, /was not used/);
  assert.equal(pairFailureKind(403), "code");
  assert.equal(pairFailureKind(null), "network");
  assert.equal(pairFailureKind(500), "server");
});

test("the account line names the role and the vault", () => {
  assert.equal(initialOf("sam"), "S");
  assert.equal(initialOf("  "), "?");
  assert.equal(initialOf("Élodie"), "É");
  assert.equal(accountLine({ role: "owner" }, "Sam’s vault"), "Owner · Sam’s vault");
  assert.equal(accountLine({ role: "member" }, "Sam’s vault"), "Member · Sam’s vault");
  // A single-person vault without accounts is its owner's.
  assert.equal(accountLine(null, ""), "Owner");
});

test("members get personal sections only; owner sections are absent, not locked", () => {
  const owner = settingsSections({ owner: true, brief: true, trial: true }).map((s) => s.id);
  assert.deepEqual(owner, ["appearance", "you", "notifications", "usage", "brief", "agents", "people", "layout", "trial"]);
  const member = settingsSections({ owner: false, brief: true, trial: true });
  assert.deepEqual(member.map((s) => s.id), ["appearance", "you", "notifications", "usage", "people", "trial"]);
  assert.equal(member.find((s) => s.id === "people")!.hint, "Pair or remove your own device");
  // Personal preferences come before activity, and activity before administration.
  const groups = settingsSections({ owner: true, brief: false, trial: false }).map((s) => s.group);
  assert.deepEqual([...new Set(groups)], ["On this device", "Activity", "Vault"]);
  assert.equal(settingsSections({ owner: true, brief: false, trial: false }).some((s) => s.id === "brief"), false);
});

test("old card ids still open their section", () => {
  assert.equal(sectionFromAnchor("#settings-use"), "usage");
  assert.equal(sectionFromAnchor("settings-people"), "people");
  assert.equal(sectionFromAnchor("settings-nope"), null);
  assert.equal(themeLabel("system"), "System");
  assert.equal(themeLabel("night"), "Night");
});

test("two completed demo runs reconcile to the summary", () => {
  const relaunch = { runs: 1, duration_ms: 12_000, tokens: 13_000, usage_status: "reported" as const };
  const finances = { runs: 1, duration_ms: 12_000, tokens: 12_000, usage_status: "reported" as const };
  const total = combineUsage([relaunch, finances]);
  assert.deepEqual(total, { runs: 2, duration_ms: 24_000, tokens: 25_000, usage_status: "reported", missing: 0 });
  assert.equal(tokensSentence(total.tokens, total.usage_status), "25,000 tokens reported");
  assert.equal(completedRunsLabel(total.runs), "2 completed runs");
  assert.equal(completedRunsLabel(1), "1 completed run");
});

test("missing usage is never zero and partial usage is a lower bound", () => {
  const reported = { runs: 1, duration_ms: 1000, tokens: 13_000, usage_status: "reported" as const };
  const unreported = { runs: 2, duration_ms: 3000, tokens: null, usage_status: "unavailable" as const };
  const mixed = combineUsage([reported, unreported]);
  assert.equal(mixed.usage_status, "partial");
  assert.equal(mixed.tokens, 13_000);
  assert.equal(mixed.runs, 3);
  assert.equal(tokensSentence(mixed.tokens, mixed.usage_status), "At least 13,000 tokens reported");

  const none = combineUsage([unreported]);
  assert.equal(none.usage_status, "unavailable");
  assert.equal(none.tokens, null);
  assert.equal(tokensSentence(none.tokens, none.usage_status), "Tokens not reported");

  // An agent whose figures failed to load makes the total a lower bound, or unknown.
  const withMissing = combineUsage([reported], 1);
  assert.equal(withMissing.usage_status, "partial");
  assert.equal(withMissing.missing, 1);
  const onlyMissing = combineUsage([], 2);
  assert.equal(onlyMissing.usage_status, "unavailable");
  assert.equal(onlyMissing.tokens, null);

  // A truly empty day is zero runs, said as such.
  const empty = combineUsage([{ runs: 0, duration_ms: 0, tokens: 0, usage_status: "none" }]);
  assert.deepEqual(empty, { runs: 0, duration_ms: 0, tokens: 0, usage_status: "none", missing: 0 });
  assert.equal(tokensSentence(empty.tokens, empty.usage_status), "No tokens used");

  assert.equal(agentTokens({ runs: 1, tokens: 13_000, usage_status: "reported" }), "13,000 tokens");
  assert.equal(agentTokens({ runs: 1, tokens: 900, usage_status: "partial" }), "at least 900 tokens");
  assert.equal(agentTokens({ runs: 1, tokens: null, usage_status: "unavailable" }), "tokens not reported");
  assert.equal(agentTokens({ runs: 0, tokens: 0, usage_status: "none" }), "No runs");
});

test("the day is the vault's, and the scope says what members cannot see", () => {
  const late = new Date("2026-12-11T23:30:00Z");
  assert.equal(vaultDayLabel(late, "Europe/London"), "Friday 11 December");
  assert.equal(vaultDayLabel(late, "Asia/Tokyo"), "Saturday 12 December");
  assert.equal(vaultDayLabel(late, "Not/AZone"), vaultDayLabel(late, "Not/AZone"), "an unknown zone still formats");
  assert.match(usageScopeLine(true), /Every agent/);
  assert.match(usageScopeLine(false), /Owner-only runs are not included/);
});

test("the trial switch warns before a full reload and puts no secret in the URL", () => {
  assert.match(TRIAL_RELOAD_WARNING, /reloads this tab/);
  assert.match(TRIAL_RELOAD_WARNING, /Save anything you are writing first/);
  const ui = readFileSync(new URL("../web/ui/rooms-account.ts", import.meta.url), "utf8");
  assert.match(ui, /roomsSwitchURL\(next\)/);
  assert.match(ui, /confirmDialog\(/);
  // roomsSwitchURL drops ?pair= before reloading (web/lib/rooms.ts).
  const lib = readFileSync(new URL("../web/lib/rooms.ts", import.meta.url), "utf8");
  assert.match(lib, /searchParams\.delete\("pair"\)/);
});

test("the account trial builds DOM with h() and keeps the legacy screens as they were (CONTRACT_TESTS #3)", () => {
  for (const file of ["../web/ui/rooms-account.ts", "../web/ui/pair.ts", "../web/ui/settings.ts", "../web/ui/runs.ts"]) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML|DOMParser/);
  }
  const pair = readFileSync(new URL("../web/ui/pair.ts", import.meta.url), "utf8");
  // Before pairing the server's capabilities are unknown: follow the request only.
  assert.match(pair, /roomsRequested\("account"\)/);
  assert.match(pair, /Pair this device/);
  const settings = readFileSync(new URL("../web/ui/settings.ts", import.meta.url), "utf8");
  assert.match(settings, /roomsEnabled\("account"\)/);
  const css = readFileSync(new URL("../web/styles/rooms-account.css", import.meta.url), "utf8");
  // Settings rules only apply when the server confirmed the trial.
  for (const rule of css.split("}").map((r) => r.trim()).filter((r) => r.includes(".rooms-settings"))) {
    assert.match(rule, /:root\[data-rooms~="account"\]/, rule.slice(0, 80));
  }
});
