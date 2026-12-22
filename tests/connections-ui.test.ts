/**
 * Unit tests and static guardrails for the owner-only outside assistant Connections UI
 * (CONTRACT_TESTS #35, #3). Imports pure helpers directly with no DOM or server required.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  canEditProposalKind, canRenewConnection, canUseConnections, classifyConnectionError, clientCallbackHost,
  clientLabel, clientScopeCaveat, collectShareableNotes, connectionExpiryText, connectionsSectionHint,
  connectionStateLabel, connectionTitle, diffPreviewLines, effectiveConnectionState, filterShareableNotes,
  formatActivityAction, formatActivityOutcome, formatActivityStamp, formatEpochAgo, formatExpiry,
  formatUsageLine, hasConnectionsFeature, initialShareLabel, isShareableNotePath, isValidIsoDate,
  mergeOutlineHeadings, pendingConnectionReviews, proposalKindLabel, proposalStateLabel, shareConflicts,
  sharePermissionsLabel, usageRatio, validateLinkInput, validateProposalEdit, validateRenewInput,
  validateShareLabel, type ConnectionProposal, type ConnectionsResponse,
} from "../web/lib/connections.ts";
import { sectionFromAnchor, settingsSections } from "../web/lib/rooms-account.ts";
import type { TreeNode } from "../web/types.ts";

const sampleProposal = (over: Partial<ConnectionProposal> = {}): ConnectionProposal => ({
  id: "prop-1",
  connection_id: "conn-1",
  client: "grok",
  label: "Work Grok",
  path: "Projects/Website/Checklist.md",
  summary: "Add task: Test preview on phone",
  state: "pending",
  created_at: 1_796_900_000_000,
  expires_at: 1_796_986_400_000,
  ...over,
});

test("#35 feature and owner role gating suppress Connections for members and old servers", () => {
  assert.equal(hasConnectionsFeature(null), false);
  assert.equal(hasConnectionsFeature({ id: "v1" }), false);
  assert.equal(hasConnectionsFeature({ id: "v1", connections: false }), false);
  assert.equal(hasConnectionsFeature({ id: "v1", connections: "yes" }), false);
  assert.equal(hasConnectionsFeature({ id: "v1", connections: true }), true);

  assert.equal(canUseConnections({ vault: { connections: true }, user: { role: "owner" } }), true);
  assert.equal(canUseConnections({ vault: { connections: true }, user: { role: "member" } }), false);
  assert.equal(canUseConnections({ vault: { connections: true }, user: null }), false);
  assert.equal(canUseConnections({ vault: { connections: false }, user: { role: "owner" } }), false);
  assert.equal(canUseConnections({ vault: {}, user: { role: "owner" } }), false);

  const today = {
    connection_reviews: [
      sampleProposal({ id: "p-pending", state: "pending" }),
      sampleProposal({ id: "p-saved", state: "saved" }),
    ],
  };
  const ownerPending = pendingConnectionReviews(today, { vault: { connections: true }, user: { role: "owner" } });
  assert.deepEqual(ownerPending.map((p) => p.id), ["p-pending"]);
  assert.deepEqual(pendingConnectionReviews(today, { vault: { connections: true }, user: { role: "member" } }), []);
  assert.deepEqual(pendingConnectionReviews(today, { vault: {}, user: { role: "owner" } }), []);
  assert.deepEqual(pendingConnectionReviews(null, { vault: { connections: true }, user: { role: "owner" } }), []);
});

test("#35 Rooms Settings includes Connections only for owners when enabled", () => {
  const withoutFlag = settingsSections({ owner: true, brief: true, trial: true }).map((s) => s.id);
  assert.equal(withoutFlag.includes("connections"), false);

  const member = settingsSections({ owner: false, brief: true, trial: true, connections: true }).map((s) => s.id);
  assert.equal(member.includes("connections"), false);

  const owner = settingsSections({ owner: true, brief: true, trial: true, connections: true });
  const conn = owner.find((s) => s.id === "connections");
  assert.ok(conn);
  assert.equal(conn.group, "Vault");
  assert.equal(conn.title, "Connections");
  assert.equal(sectionFromAnchor("#settings-connections"), "connections");
  assert.equal(sectionFromAnchor("settings-connections"), "connections");
});

test("#34/#35 client labels, callback hosts and account-wide scope caveats cover Grok bots and Claude sessions incl Duet", () => {
  assert.equal(clientLabel("grok"), "Grok Bot");
  assert.equal(clientLabel("claude"), "Claude");
  assert.equal(clientCallbackHost("claude"), "claude.ai");
  assert.equal(clientCallbackHost("grok"), "www.cursor.com");
  assert.equal(clientCallbackHost("unknown"), "");
  assert.match(clientScopeCaveat("grok"), /www\.cursor\.com/);
  assert.match(clientScopeCaveat("grok"), /other Grok bots/i);
  assert.match(clientScopeCaveat("claude"), /claude\.ai/);
  assert.match(clientScopeCaveat("claude"), /other Claude sessions.*Duet/i);
  assert.equal(connectionTitle("claude", "Personal"), "Claude · Personal");
  assert.equal(connectionTitle("claude", "Claude"), "Claude");
  assert.equal(connectionStateLabel("pending"), "Waiting to link");
  assert.equal(connectionStateLabel("revoked"), "Disconnected");
  assert.equal(proposalStateLabel("saved", false), "Saved");
  assert.equal(proposalStateLabel("saved", true), "Saved with owner edits");
  assert.equal(proposalKindLabel("reschedule"), "Reschedule task");
  assert.equal(sharePermissionsLabel({ capture: false, changes: false }), "Read only");
  assert.equal(sharePermissionsLabel({ capture: true, changes: false }), "Read · Capture");
  assert.equal(sharePermissionsLabel({ capture: true, changes: true }), "Read · Capture · Task changes");
});

test("#35 input validators enforce contract limits for link, renew, share label and proposal edits", () => {
  assert.deepEqual(validateLinkInput({ client: "claude", label: "  My Claude  ", days: 7, limit: 100 }), {
    ok: true,
    value: { client: "claude", label: "My Claude", days: 7, limit: 100 },
  });
  assert.equal(validateLinkInput({ client: "other", label: "Test", days: 7, limit: 100 }).ok, false);
  assert.equal(validateLinkInput({ client: "grok", label: "   ", days: 7, limit: 100 }).ok, false);
  assert.equal(validateLinkInput({ client: "grok", label: "x".repeat(61), days: 7, limit: 100 }).ok, false);
  assert.equal(validateLinkInput({ client: "grok", label: "Work", days: 0, limit: 100 }).ok, false);
  assert.equal(validateLinkInput({ client: "grok", label: "Work", days: 31, limit: 100 }).ok, false);
  assert.equal(validateLinkInput({ client: "grok", label: "Work", days: 7.5, limit: 100 }).ok, false);
  assert.equal(validateLinkInput({ client: "grok", label: "Work", days: 7, limit: 0 }).ok, false);
  assert.equal(validateLinkInput({ client: "grok", label: "Work", days: 7, limit: 1001 }).ok, false);

  assert.equal(validateRenewInput({ days: 30, limit: 1000 }).ok, true);
  assert.equal(validateRenewInput({ days: 1, limit: 1 }).ok, true);
  assert.equal(validateRenewInput({ days: 31, limit: 50 }).ok, false);

  assert.equal(validateShareLabel("  Launch checklist  ").ok, true);
  assert.equal(validateShareLabel("").ok, false);
  assert.equal(validateShareLabel("   ").ok, false);
  assert.equal(validateShareLabel("a".repeat(81)).ok, false);
  assert.equal(validateShareLabel("Bad\nlabel").ok, false);
  assert.equal(validateLinkInput({ client: "grok", label: "Bad\u0007label", days: 7, limit: 100 }).ok, false);

  assert.equal(isValidIsoDate("2027-01-15"), true);
  assert.equal(isValidIsoDate("2028-02-29"), true);
  assert.equal(isValidIsoDate("2027-02-29"), false);
  assert.equal(isValidIsoDate("2027-02-30"), false);
  assert.equal(isValidIsoDate("2027-13-01"), false);
  assert.equal(isValidIsoDate("2027/01/15"), false);

  assert.equal(canEditProposalKind("note"), true);
  assert.equal(canEditProposalKind("task"), true);
  assert.equal(canEditProposalKind("reschedule"), true);
  assert.equal(canEditProposalKind("done"), false);

  assert.equal(validateProposalEdit("done", "anything").ok, false);
  assert.equal(validateProposalEdit("reschedule", "2027-01-15").ok, true);
  assert.equal(validateProposalEdit("reschedule", "2027-02-30").ok, false);
  assert.equal(validateProposalEdit("task", "Line one\nLine two").ok, false);
  assert.equal(validateProposalEdit("task", "Check phone layout").ok, true);
  assert.equal(validateProposalEdit("note", "Line one\nLine two").ok, false);
  assert.equal(validateProposalEdit("note", "   ").ok, false);
});

test("#35 source picker collects only .org/.md/.markdown files, filters accurately and flags share conflicts", () => {
  assert.equal(isShareableNotePath("Projects/Plan.md"), true);
  assert.equal(isShareableNotePath("Projects/Tasks.ORG"), true);
  assert.equal(isShareableNotePath("Notes/Brief.markdown"), true);
  assert.equal(isShareableNotePath("Sources/Scan.pdf"), false);
  assert.equal(isShareableNotePath("Assets/Hero.png"), false);

  const tree: TreeNode = {
    name: "",
    path: "",
    type: "dir",
    children: [
      {
        name: "Projects",
        path: "Projects",
        type: "dir",
        children: [
          { name: "Launch checklist.org", path: "Projects/Website/Launch checklist.org", type: "file" },
          { name: "Brief.md", path: "Projects/Website/Brief.md", type: "file" },
          { name: "Mockup.png", path: "Projects/Website/Mockup.png", type: "file" },
        ],
      },
      { name: "Inbox.markdown", path: "Inbox.markdown", type: "file" },
      { name: "Budget.csv", path: "Budget.csv", type: "file" },
    ],
  };

  const notes = collectShareableNotes(tree);
  assert.deepEqual(notes.map((n) => n.path), [
    "Inbox.markdown",
    "Projects/Website/Brief.md",
    "Projects/Website/Launch checklist.org",
  ]);

  const matched = filterShareableNotes(notes, "website launch");
  assert.deepEqual(matched.map((n) => n.path), ["Projects/Website/Launch checklist.org"]);
  assert.deepEqual(filterShareableNotes(notes, "inbox").map((n) => n.title), ["Inbox"]);
  assert.deepEqual(filterShareableNotes(notes, "nonexistent"), []);

  // #33/#35: explicit public label is blank by default for new shares (never derived from path),
  // preserved only when reviewing the exact same share, and cleared on note or heading change.
  const reviewTarget = { path: "Projects/Website/Launch checklist.org", heading: 12, label: "Launch checks" };
  assert.equal(initialShareLabel(null, { path: "Projects/Website/Launch checklist.org" }), "");
  assert.equal(initialShareLabel(undefined, { path: "Projects/Website/Launch checklist.org", heading: 12 }), "");
  assert.equal(initialShareLabel(reviewTarget, { path: "Projects/Website/Launch checklist.org", heading: 12 }), "Launch checks");
  assert.equal(initialShareLabel(reviewTarget, { path: "Projects/Website/Launch checklist.org", heading: 5 }), "");
  assert.equal(initialShareLabel(reviewTarget, { path: "Projects/Website/Launch checklist.org" }), "");
  assert.equal(initialShareLabel(reviewTarget, { path: "Projects/Website/Brief.md", heading: 12 }), "");

  // Whole-page outline stays available while selecting sibling headings.
  const wholeOutline = [
    { line: 3, title: "Intro" },
    { line: 12, title: "Launch checks" },
    { line: 24, title: "Risks" },
  ];
  assert.deepEqual(
    mergeOutlineHeadings(wholeOutline, [{ line: 12, title: "Launch checks" }]),
    wholeOutline,
  );
  assert.deepEqual(
    mergeOutlineHeadings(null, [{ line: 12, title: "Launch checks" }]),
    [{ line: 12, title: "Launch checks" }],
  );

  const existing = [
    { id: "s1", path: "Projects/Website/Brief.md", label: "Website brief", state: "current" as const, capture: true, changes: false },
    { id: "s2", path: "Inbox.markdown", label: "Inbox", state: "outdated" as const, capture: false, changes: true },
  ];
  const replaceSame = shareConflicts(existing, "Projects/Website/Brief.md", true);
  assert.equal(replaceSame.samePath?.id, "s1");
  assert.equal(replaceSame.replacedCapture, null);

  const moveCapture = shareConflicts(existing, "Inbox.markdown", true);
  assert.equal(moveCapture.samePath?.id, "s2");
  assert.equal(moveCapture.replacedCapture?.id, "s1");

  const readOnlyNew = shareConflicts(existing, "Projects/Website/Launch checklist.org", false);
  assert.equal(readOnlyNew.samePath, null);
  assert.equal(readOnlyNew.replacedCapture, null);
});

test("#35 epoch time, usage, hints, errors and diff preview helpers stay deterministic", () => {
  const now = Date.UTC(2026, 11, 15, 14, 30, 0);
  assert.equal(formatEpochAgo(now - 20_000, now), "just now");
  assert.equal(formatEpochAgo(now - 5 * 60_000, now), "5 min ago");
  assert.equal(formatEpochAgo(now - 3 * 3_600_000, now), "3 h ago");
  assert.equal(formatExpiry(now - 1000, now), "Expired");
  assert.equal(formatExpiry(now + 10 * 60_000, now), "Expires in 10 min");
  assert.equal(formatExpiry(now + 6 * 86_400_000, now), "Expires in 6 days");
  assert.equal(formatActivityStamp(now - 10 * 60_000, now, "UTC"), "Today 14:20");
  assert.equal(formatActivityStamp(now - 86_400_000, now, "UTC"), "Yesterday 14:30");

  assert.equal(formatUsageLine(12, 100), "12 of 100 daily requests used");
  assert.equal(usageRatio(25, 100), 0.25);
  assert.equal(usageRatio(150, 100), 1);
  assert.equal(formatActivityAction("peers_propose_task_change"), "Proposed task change");
  assert.equal(formatActivityOutcome("rate_limited"), "Limit reached");

  const snap: ConnectionsResponse = {
    endpoint: "https://mcp.example.invalid/mcp",
    connections: [{
      id: "c1", client: "claude", label: "Personal", state: "linked",
      expires_at: now + 86_400_000, used: 2, limit: 100,
      shares: [{ id: "s1", path: "A.md", label: "A", state: "outdated", capture: false, changes: false }],
    }],
    proposals: [sampleProposal()],
    activity: [],
  };
  assert.equal(connectionsSectionHint(snap, now), "1 waiting for review");
  assert.equal(connectionsSectionHint({ ...snap, proposals: [] }, now), "1 connected · 1 share paused");
  assert.equal(connectionsSectionHint({ endpoint: null, connections: [], proposals: [], activity: [] }, now), "Private preview only");

  // #35 expiry & renew gating: Renew is only allowed when actively linked; expired accounts never show future expiry.
  const linkedActive = { state: "linked" as const, expires_at: now + 86_400_000 };
  const linkedClockExpired = { state: "linked" as const, expires_at: now - 1000 };
  const pausedActive = { state: "paused" as const, expires_at: now + 86_400_000 };
  const expiredWithFutureGrant = { state: "expired" as const, expires_at: now + 7 * 86_400_000 };
  const pendingActive = { state: "pending" as const, expires_at: now + 7 * 86_400_000 };
  const revokedConn = { state: "revoked" as const, expires_at: now + 7 * 86_400_000 };

  assert.equal(effectiveConnectionState(linkedActive, now), "linked");
  assert.equal(effectiveConnectionState(linkedClockExpired, now), "expired");
  assert.equal(effectiveConnectionState(pausedActive, now), "paused");
  assert.equal(effectiveConnectionState(expiredWithFutureGrant, now), "expired");

  assert.equal(canRenewConnection(linkedActive, now), true);
  assert.equal(canRenewConnection(linkedClockExpired, now), false);
  assert.equal(canRenewConnection(pausedActive, now), false);
  assert.equal(canRenewConnection(expiredWithFutureGrant, now), false);
  assert.equal(canRenewConnection(pendingActive, now), false);
  assert.equal(canRenewConnection(revokedConn, now), false);

  assert.equal(connectionExpiryText(expiredWithFutureGrant, now), "Expired · new link required");
  assert.equal(connectionExpiryText(linkedClockExpired, now), "Expired · new link required");
  assert.equal(connectionExpiryText(pendingActive, now), "Link pending");
  assert.equal(connectionExpiryText(revokedConn, now), "");
  assert.match(connectionExpiryText(linkedActive, now), /^Expires in 1 day$/);

  assert.equal(
    connectionsSectionHint({
      endpoint: "https://mcp.example.invalid/mcp",
      connections: [{
        id: "c-exp", client: "claude", label: "Old", state: "linked",
        expires_at: now - 1000, used: 0, limit: 100, shares: [],
      }],
      proposals: [],
      activity: [],
    }, now),
    "None connected",
  );

  assert.equal(classifyConnectionError(Object.assign(new Error("source changed"), { status: 409 })).kind, "conflict");
  assert.equal(classifyConnectionError(Object.assign(new Error("timed out"), { status: 504 })).kind, "ambiguous");
  assert.equal(classifyConnectionError(new TypeError("Failed to fetch")).kind, "ambiguous");
  assert.equal(classifyConnectionError(Object.assign(new Error("forbidden"), { status: 403 })).kind, "forbidden");
  assert.equal(classifyConnectionError(Object.assign(new Error("bad label"), { status: 400 })).kind, "validation");

  const diff = diffPreviewLines(
    "## Launch checks\n- [ ] Verify preview link",
    "## Launch checks\n- [ ] Verify preview link\n- [ ] Test preview on phone",
  );
  assert.deepEqual(diff.beforeLines.map((l) => l.changed), [false, false]);
  assert.deepEqual(diff.afterLines.map((l) => l.changed), [false, false, true]);
});

test("#35 static guardrails: h() only, no storage/secrets/external resources, scoped CSS and owner-only wiring", () => {
  const libSrc = readFileSync(new URL("../web/lib/connections.ts", import.meta.url), "utf8");
  const uiSrc = readFileSync(new URL("../web/ui/connections.ts", import.meta.url), "utf8");
  const cssSrc = readFileSync(new URL("../web/styles/rooms-connections.css", import.meta.url), "utf8");
  const settingsSrc = readFileSync(new URL("../web/ui/settings.ts", import.meta.url), "utf8");
  const homeSrc = readFileSync(new URL("../web/ui/rooms-home.ts", import.meta.url), "utf8");

  const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  for (const [name, src] of [["web/lib/connections.ts", libSrc], ["web/ui/connections.ts", uiSrc]] as const) {
    const code = stripComments(src);
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createContextualFragment|document\.write|eval\s*\(|new\s+Function/, `${name}: no HTML parsing (#3)`);
    assert.doesNotMatch(code, /localStorage|sessionStorage|indexedDB|document\.cookie/, `${name}: no browser storage (#35)`);
    assert.doesNotMatch(code, /\bconsole\.(log|info|warn|error|debug|trace)\b/, `${name}: no console logging of responses or codes (#35)`);
    assert.doesNotMatch(code, /history\.(pushState|replaceState)|location\.(search|hash|assign|replace)/, `${name}: no URL or history mutation with secrets (#35)`);
    assert.doesNotMatch(code, /https?:\/\//, `${name}: no external URLs`);
  }

  // #33/#35: never auto-fill share labels from file paths.
  assert.doesNotMatch(libSrc, /\bsuggestShareLabel\b/, "no path-derived share label autofill helper");
  assert.doesNotMatch(uiSrc, /\bsuggestShareLabel\b/, "UI never auto-fills share label from path");

  // One-time linking code and sensitive contents must clear on dismiss, background expiry, section leave, dispose and account loss.
  assert.match(uiSrc, /onEnterSection,/);
  assert.match(uiSrc, /onLeaveSection,/);
  assert.match(uiSrc, /document\.addEventListener\("visibilitychange",\s*checkActiveLinkExpiry\)/);
  assert.match(uiSrc, /watchOwnerAccess/);
  assert.match(uiSrc, /e\.key === "Enter"/);
  assert.match(uiSrc, /vault time zone/i);
  assert.match(uiSrc, /Clipboard caution/i);
  assert.match(uiSrc, /other vault owners/i);

  // Settings wires Connections only inside the Rooms account branch, lazy-fetches on enter, clears on leave, and disposes on route exit.
  assert.match(settingsSrc, /canUseConnections\(s\)/);
  assert.match(settingsSrc, /connectionsPane\?\.onEnterSection\(\)/);
  assert.match(settingsSrc, /connectionsPane\?\.onLeaveSection\(\)/);
  assert.match(settingsSrc, /store\.on\(\["route",/);

  // Home hooks pending connection reviews inside shared secondary() for ordinary Rooms + Book and refreshes via loadToday.
  assert.match(homeSrc, /homeConnectionReviews\(/);
  assert.match(homeSrc, /loadToday\(true\)/);

  // CSS rules (including those nested inside @media / @container blocks) must be scoped to Rooms.
  const cssNoComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(cssNoComments, /@import|https?:\/\/|url\(/i, "no external CSS resources");
  const strippedAt = cssNoComments.replace(/@(?:media|container)[^{]*\{/g, "");
  for (const rawBlock of strippedAt.split("}")) {
    const head = rawBlock.split("{")[0]?.trim() ?? "";
    if (!head || head.startsWith("@")) continue;
    for (const sel of head.split(",").map((s) => s.trim()).filter(Boolean)) {
      assert.match(sel, /^:root\[data-rooms/, `unscoped selector in rooms-connections.css: ${sel}`);
    }
  }
});
