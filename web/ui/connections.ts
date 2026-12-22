/**
 * Owner-only outside assistant Connections UI (Settings section, source picker & exact preview,
 * linking code reveal, lifecycle controls, activity, and shared Proposal Review modal for Home
 * and Settings; CONTRACT_TESTS #35). Built exclusively with h(); no browser storage or HTML parsing.
 */
import { api } from "../lib/api.ts";
import {
  canEditProposalKind, canRenewConnection, canUseConnections, classifyConnectionError, clientCallbackHost,
  clientLabel, clientScopeCaveat, collectShareableNotes, connectionExpiryText, connectionsSectionHint,
  connectionStateLabel, connectionTitle, diffPreviewLines, effectiveConnectionState, filterShareableNotes,
  formatActivityAction, formatActivityOutcome, formatActivityStamp, formatEpochAgo, formatExpiry,
  formatUsageLine, initialShareLabel, mergeOutlineHeadings, pendingConnectionReviews, proposalKindLabel,
  proposalStateLabel, shareConflicts, sharePermissionsLabel, usageRatio, validateLinkInput,
  validateProposalEdit, validateRenewInput, validateShareLabel,
  type ConnectionActivity, type ConnectionClient, type ConnectionProposal, type ConnectionRecord,
  type ConnectionShare, type ConnectionsResponse, type LinkResponse, type PreviewHeading,
  type ProposalReview, type PrivateExcerpt, type ShareableNote, type SharePreview,
} from "../lib/connections.ts";
import { h, replace } from "../lib/dom.ts";
import { icon } from "../lib/icons.ts";
import { fail, go, loadToday, loadTree, store, toast } from "../state.ts";
import { openModal, skeletonLines, withButtonLoading } from "./common.ts";
import { openSettingsSection } from "./rooms-account.ts";

// ------------------------------------------------------------------ helpers

async function copyQuietly(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

/** Fire immediately if owner access, account identity, vault identity or capability is lost. */
function watchOwnerAccess(onLost: () => void): () => void {
  const initial = store.get();
  const initialUserId = initial.user?.id ?? null;
  const initialVaultId = initial.vault?.id ?? null;
  let lost = false;
  return store.on(["user", "vault", "needsPairing"], (cur) => {
    if (lost) return;
    if (
      cur.needsPairing
      || !canUseConnections(cur)
      || (cur.user?.id ?? null) !== initialUserId
      || (cur.vault?.id ?? null) !== initialVaultId
    ) {
      lost = true;
      onLost();
    }
  });
}

function modalHeader(titleText: string, onClose: () => void, titleElRef?: (el: HTMLHeadingElement) => void): HTMLElement {
  const heading = h("h2", { class: "conn-modal-title", tabindex: -1 }, titleText) as HTMLHeadingElement;
  titleElRef?.(heading);
  return h("div", { class: "conn-modal-head" },
    heading,
    h("button", {
      type: "button",
      class: "conn-modal-close",
      "aria-label": "Close dialog",
      onclick: onClose,
    }, icon("x", 18)));
}

function statusPill(text: string, tone: "ok" | "warn" | "danger" | "muted" | "info" = "muted"): HTMLElement {
  return h("span", { class: ["conn-pill", `is-${tone}`] }, text);
}

function connectionTone(state: ConnectionRecord["state"]): "ok" | "warn" | "danger" | "muted" | "info" {
  switch (state) {
    case "linked": return "ok";
    case "pending": return "info";
    case "paused": return "warn";
    case "expired": return "warn";
    case "revoked": return "muted";
  }
}

function proposalTone(state: ConnectionProposal["state"]): "ok" | "warn" | "danger" | "muted" | "info" {
  switch (state) {
    case "pending": return "info";
    case "applying": return "info";
    case "saved": return "ok";
    case "uncertain": return "danger";
    case "outdated": return "warn";
    case "reverted": return "warn";
    case "declined": return "muted";
    case "cancelled": return "muted";
    case "expired": return "muted";
  }
}

/** Wipe any draft text in form inputs/textareas before detaching a modal or section. */
function clearInputsIn(root: ParentNode): void {
  for (const el of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
    el.value = "";
  }
}

/**
 * Confirmation dialog that automatically closes and resolves false if owner access is lost,
 * the parent modal closes, or the Connections section is left (#35).
 */
function openTrackedConfirm(opts: {
  title: string;
  text: string;
  confirm: string;
  danger?: boolean;
  register?: (closer: () => void) => () => void;
}): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    let unregister: (() => void) | null = null;
    let stopOwnerWatch: (() => void) | null = null;
    const done = (v: boolean): void => {
      if (settled) return;
      settled = true;
      unregister?.();
      unregister = null;
      stopOwnerWatch?.();
      stopOwnerWatch = null;
      resolve(v);
    };
    const close = openModal((doClose) => h("div", null,
      h("h3", null, opts.title),
      h("p", null, opts.text),
      h("div", { class: "actions" },
        h("button", { type: "button", class: "btn", onclick: () => { done(false); doClose(); } }, "Cancel"),
        h("button", {
          type: "button",
          class: ["btn", opts.danger ? "danger" : "primary"],
          onclick: () => { done(true); doClose(); },
        }, opts.confirm)),
    ), {
      label: opts.title,
      onClose: () => done(false),
    });
    unregister = opts.register?.(close) ?? null;
    stopOwnerWatch = watchOwnerAccess(close);
  });
}

// ------------------------------------------------------------------ guarded undo action

async function runGuardedUndo(
  proposal: ConnectionProposal,
  opts: {
    button?: HTMLButtonElement;
    registerConfirm?: (closer: () => void) => () => void;
    isAborted?: () => boolean;
    onUpdated: (next: ConnectionProposal | null, info: { conflict?: string; ambiguous?: string }) => void;
    onChanged?: () => Promise<void> | void;
  },
): Promise<void> {
  if (opts.button) opts.button.disabled = true;
  let ok = false;
  try {
    ok = await openTrackedConfirm({
      title: "Undo this saved edit?",
      text: "Peers will revert this edit only if the note has not changed since it was saved. "
        + "Affected assistant shares will pause and the assistant will see “Reverted”. Earlier reads cannot be recalled.",
      confirm: "Undo edit",
      danger: true,
      register: opts.registerConfirm,
    });
  } finally {
    if (opts.button && opts.button.isConnected) opts.button.disabled = false;
  }
  if (!ok || opts.isAborted?.() || !canUseConnections(store.get())) return;
  const run = async (): Promise<void> => {
    try {
      await api.post("/api/connections/undo", { id: proposal.id });
      if (opts.isAborted?.()) return;
      let refreshed: ConnectionProposal | null = null;
      try {
        const snap = await api.get<ConnectionsResponse>("/api/connections");
        refreshed = snap.proposals.find((p) => p.id === proposal.id) ?? null;
      } catch { /* fallback to reverted state below */ }
      if (opts.isAborted?.()) return;
      toast("Edit reverted");
      await opts.onChanged?.();
      if (opts.isAborted?.()) return;
      opts.onUpdated(refreshed ?? { ...proposal, state: "reverted", can_undo: false }, {});
    } catch (err) {
      if (opts.isAborted?.()) return;
      const info = classifyConnectionError(err);
      let refreshed: ConnectionProposal | null = null;
      try {
        const snap = await api.get<ConnectionsResponse>("/api/connections");
        refreshed = snap.proposals.find((p) => p.id === proposal.id) ?? null;
      } catch { /* keep null */ }
      if (opts.isAborted?.()) return;
      await opts.onChanged?.();
      if (opts.isAborted?.()) return;
      if (info.kind === "conflict") {
        opts.onUpdated(refreshed, {
          conflict: "Another edit followed yours — undo stopped to protect the newer version. Open the note to review it.",
        });
        return;
      }
      if (info.kind === "ambiguous") {
        opts.onUpdated(refreshed, {
          ambiguous: "The connection was interrupted while undoing. Status was refreshed — check the note before trying again.",
        });
        return;
      }
      fail(err);
      opts.onUpdated(refreshed, {});
    }
  };
  if (opts.button) {
    await withButtonLoading(opts.button, run, "Reverting…");
  } else {
    await run();
  }
}

// ------------------------------------------------------------------ shared Proposal Review modal

export type ReviewModalOptions = {
  onChanged?: () => Promise<void> | void;
  onOpenSettings?: () => void;
  onClosed?: () => void;
};

/**
 * Shared review dialog opened from both Home (`today.connection_reviews`) and Settings → Connections.
 * Never default-approves or submits on Enter; edits require an explicit fresh preview before Apply.
 */
export function openConnectionReviewModal(
  initialProposal: ConnectionProposal,
  opts: ReviewModalOptions = {},
): () => void {
  let activeProposal: ConnectionProposal = initialProposal;
  let reviewData: ProposalReview | null = null;
  let reviewedEdit: string | undefined;
  let editing = false;
  let draftValue = "";
  let draftError = "";
  let mode: "loading" | "ready" | "error" | "conflict" | "ambiguous" | "receipt" =
    initialProposal.state === "pending" ? "loading" : "receipt";
  let bannerText = "";
  let busy = false;
  let reqSeq = 0;
  let closed = false;
  let titleEl: HTMLHeadingElement | null = null;
  let activeConfirmClose: (() => void) | null = null;

  const bodyHost = h("div", { class: "conn-modal-body" });
  const footHost = h("div", { class: "conn-modal-foot" });
  let stopOwnerWatch: (() => void) | null = null;
  let stopRouteWatch: (() => void) | null = null;

  const registerNestedConfirm = (closer: () => void): (() => void) => {
    activeConfirmClose?.();
    activeConfirmClose = closer;
    return () => {
      if (activeConfirmClose === closer) activeConfirmClose = null;
    };
  };

  const notifyChanged = async (): Promise<void> => {
    try { await opts.onChanged?.(); } catch { /* caller handles errors */ }
  };

  const openSource = (path: string): void => {
    close();
    go({ view: "page", path });
  };

  const openConnections = (): void => {
    close();
    if (opts.onOpenSettings) opts.onOpenSettings();
    else openSettingsSection("connections");
  };

  const focusTitle = (): void => {
    queueMicrotask(() => {
      if (!closed && titleEl?.isConnected) titleEl.focus({ preventScroll: true });
    });
  };

  const fetchReview = async (proposal: ConnectionProposal, edit?: string): Promise<void> => {
    if (closed) return;
    activeConfirmClose?.();
    activeConfirmClose = null;
    const seq = ++reqSeq;
    activeProposal = proposal;
    busy = true;
    editing = false;
    draftError = "";
    bannerText = "";
    mode = "loading";
    render();
    try {
      const payload: { id: string; edit?: string } = edit !== undefined
        ? { id: proposal.id, edit }
        : { id: proposal.id };
      const res = await api.post<ProposalReview>("/api/connections/review", payload);
      if (closed || seq !== reqSeq) return;
      reviewData = res;
      activeProposal = res.proposal;
      reviewedEdit = edit;
      busy = false;
      if (res.proposal.state !== "pending") {
        mode = "receipt";
      } else {
        mode = "ready";
      }
      render();
      focusTitle();
    } catch (err) {
      if (closed || seq !== reqSeq) return;
      busy = false;
      const info = classifyConnectionError(err);
      if (info.kind === "conflict") {
        mode = "conflict";
        bannerText = info.message;
        void notifyChanged();
      } else {
        mode = "error";
        bannerText = info.message;
      }
      render();
      focusTitle();
    }
  };

  const refreshReceiptOnly = async (): Promise<void> => {
    if (closed || busy) return;
    const seq = ++reqSeq;
    busy = true;
    render();
    try {
      const snap = await api.get<ConnectionsResponse>("/api/connections");
      if (closed || seq !== reqSeq) return;
      const found = snap.proposals.find((p) => p.id === activeProposal.id);
      await notifyChanged();
      if (closed || seq !== reqSeq) return;
      busy = false;
      if (found) {
        activeProposal = found;
        if (found.state !== "pending") {
          mode = "receipt";
          bannerText = "";
        } else {
          mode = "ambiguous";
          bannerText = "This proposal still appears pending after the interrupted request. Open the note or reload the review before trying again.";
        }
      } else {
        mode = "ambiguous";
        bannerText = "Couldn’t find an updated receipt for this proposal. Check the note before taking another action.";
      }
      render();
      focusTitle();
    } catch {
      if (closed || seq !== reqSeq) return;
      busy = false;
      mode = "ambiguous";
      bannerText = "Couldn’t confirm whether the change was saved. Reconnect and refresh status before trying again.";
      render();
      focusTitle();
    }
  };

  const applyReviewed = async (): Promise<void> => {
    if (closed || busy || editing || mode !== "ready" || !reviewData || reviewData.proposal.state !== "pending" || !canUseConnections(store.get())) return;
    const seq = ++reqSeq;
    busy = true;
    bannerText = "";
    render();
    try {
      const payload: { id: string; review: string; edit?: string } = reviewedEdit !== undefined
        ? { id: activeProposal.id, review: reviewData.review, edit: reviewedEdit }
        : { id: activeProposal.id, review: reviewData.review };
      await api.post("/api/connections/apply", payload);
      if (closed || seq !== reqSeq) return;
      let refreshed: ConnectionProposal | null = null;
      try {
        const snap = await api.get<ConnectionsResponse>("/api/connections");
        refreshed = snap.proposals.find((p) => p.id === activeProposal.id) ?? null;
      } catch { /* fallback below */ }
      if (closed || seq !== reqSeq) return;
      const edited = Boolean(reviewedEdit !== undefined && reviewedEdit !== reviewData.original);
      activeProposal = refreshed ?? {
        ...activeProposal,
        state: "saved",
        edited,
        can_undo: true,
      };
      mode = "receipt";
      busy = false;
      toast("Edit saved in Peers");
      await notifyChanged();
      if (!closed) {
        render();
        focusTitle();
      }
    } catch (err) {
      if (closed || seq !== reqSeq) return;
      busy = false;
      const info = classifyConnectionError(err);
      if (info.kind === "conflict") {
        mode = "conflict";
        bannerText = info.message;
        void notifyChanged();
        render();
        focusTitle();
        return;
      }
      if (info.kind === "ambiguous") {
        mode = "ambiguous";
        bannerText = "The response was lost — checking saved receipts…";
        render();
        await refreshReceiptOnly();
        return;
      }
      bannerText = info.message;
      fail(err);
      render();
    }
  };

  const declineProposal = async (): Promise<void> => {
    if (closed || busy || mode !== "ready" || !canUseConnections(store.get())) return;
    const seq = ++reqSeq;
    busy = true;
    bannerText = "";
    render();
    try {
      await api.post("/api/connections/decline", { id: activeProposal.id });
      if (closed || seq !== reqSeq) return;
      activeProposal = { ...activeProposal, state: "declined", can_undo: false };
      mode = "receipt";
      busy = false;
      toast("Proposal declined");
      await notifyChanged();
      if (!closed) {
        render();
        focusTitle();
      }
    } catch (err) {
      if (closed || seq !== reqSeq) return;
      busy = false;
      const info = classifyConnectionError(err);
      if (info.kind === "conflict") {
        mode = "conflict";
        bannerText = info.message;
        void notifyChanged();
      } else if (info.kind === "ambiguous") {
        mode = "ambiguous";
        bannerText = "The response was lost — checking status…";
        render();
        await refreshReceiptOnly();
        return;
      } else {
        bannerText = info.message;
        fail(err);
      }
      render();
    }
  };

  const renderDiff = (before: string, after: string): HTMLElement => {
    const { beforeLines, afterLines } = diffPreviewLines(before, after);
    const makePane = (heading: string, lines: { text: string; changed: boolean }[], kind: "before" | "after") =>
      h("div", { class: ["conn-diff-pane", `is-${kind}`] },
        h("div", { class: "conn-diff-label" }, heading),
        h("pre", { class: "conn-diff-code" },
          lines.length
            ? lines.map((line) => h("span", { class: ["conn-diff-line", line.changed && "is-changed"] },
                line.changed ? (kind === "after" ? "+ " : "− ") : "  ",
                line.text || " "))
            : h("span", { class: "conn-diff-line muted" }, "(empty)")));
    return h("div", { class: "conn-diff-grid", "aria-label": "Proposed change preview" },
      makePane("Current note", beforeLines, "before"),
      makePane("After applying", afterLines, "after"));
  };

  const render = (): void => {
    if (closed) return;
    const p = activeProposal;
    const who = connectionTitle(p.client, p.label);
    const kind = reviewData?.kind;
    const isRevised = Boolean(
      reviewData && reviewedEdit !== undefined && reviewData.original !== undefined && reviewedEdit !== reviewData.original,
    );

    if (titleEl) {
      if (mode === "receipt") {
        titleEl.textContent = p.state === "saved"
          ? (p.edited ? "Edit saved with your changes" : "Edit saved in Peers")
          : p.state === "reverted" ? "Edit reverted"
          : p.state === "declined" ? "Proposal declined"
          : p.state === "uncertain" ? "Outcome uncertain"
          : proposalStateLabel(p.state, p.edited);
      } else if (mode === "conflict") {
        titleEl.textContent = "Changed since review · compare again";
      } else if (mode === "ambiguous") {
        titleEl.textContent = "Checking whether the edit was saved";
      } else if (editing) {
        titleEl.textContent = kind === "reschedule" ? "Change proposed date" : "Edit draft privately";
      } else {
        titleEl.textContent = isRevised
          ? `Review your revision of ${clientLabel(p.client)}’s draft`
          : `Review ${clientLabel(p.client)} proposal`;
      }
    }

    const headMeta = h("div", { class: "conn-review-meta" },
      h("div", { class: "conn-review-who" },
        h("strong", null, who),
        kind ? statusPill(proposalKindLabel(kind), "info") : null,
        statusPill(proposalStateLabel(p.state, p.edited), proposalTone(p.state))),
      h("div", { class: "conn-review-dest" },
        h("span", { class: "conn-path" }, p.path),
        h("button", {
          type: "button",
          class: "btn quiet small conn-inline-btn",
          onclick: () => openSource(p.path),
        }, icon("file", 14), "Open source")),
      p.state === "pending" && p.expires_at
        ? h("p", { class: "conn-sub-meta" }, formatExpiry(p.expires_at))
        : null);

    const nodes: (Node | null)[] = [headMeta];
    const footNodes: (Node | null)[] = [];

    if (mode === "loading") {
      nodes.push(
        h("p", { class: "conn-summary" }, p.summary),
        skeletonLines(["92%", "78%", "86%", "64%"], { label: "Loading exact proposal preview" }),
      );
      footNodes.push(
        h("button", { type: "button", class: "btn conn-btn", onclick: close }, "Close"),
      );
    } else if (mode === "error") {
      nodes.push(
        h("div", { class: "conn-callout is-danger", role: "alert" },
          h("strong", null, "Couldn’t load this proposal"),
          h("p", null, bannerText || "Check your connection and try again.")),
      );
      footNodes.push(
        h("button", { type: "button", class: "btn conn-btn", onclick: close }, "Close"),
        h("button", {
          type: "button",
          class: "btn conn-btn",
          disabled: busy,
          onclick: () => { if (!busy && !closed) void fetchReview(activeProposal, reviewedEdit); },
        }, "Try again"),
      );
    } else if (mode === "conflict") {
      nodes.push(
        h("div", { class: "conn-callout is-warn", role: "alert" },
          h("strong", null, "Changed since review · compare again"),
          h("p", null, bannerText || "The note changed or another proposal superseded this preview. No unreviewed change was written.")),
        h("p", { class: "conn-muted" },
          "Reload the review to see whether this proposal can still be reviewed, or open the current note directly."),
      );
      footNodes.push(
        h("button", { type: "button", class: "btn conn-btn", onclick: close }, "Close"),
        h("button", { type: "button", class: "btn conn-btn", onclick: () => openSource(p.path) }, "Open source"),
        h("button", {
          type: "button",
          class: "btn conn-btn",
          disabled: busy,
          onclick: () => { if (!busy && !closed) void fetchReview(activeProposal); },
        }, "Reload review"),
      );
    } else if (mode === "ambiguous") {
      nodes.push(
        h("div", { class: "conn-callout is-warn", role: "status" },
          h("strong", null, "Response interrupted — not retrying automatically"),
          h("p", null, bannerText || "Checking receipts before taking any further action.")),
        h("p", { class: "conn-muted" },
          "To prevent duplicate writes, Peers does not re-send Apply automatically. Refresh status or open the note to verify."),
      );
      footNodes.push(
        h("button", { type: "button", class: "btn conn-btn", onclick: close }, "Close"),
        h("button", { type: "button", class: "btn conn-btn", onclick: () => openSource(p.path) }, "Open source"),
        h("button", {
          type: "button",
          class: "btn conn-btn",
          disabled: busy,
          onclick: () => { if (!busy && !closed) void refreshReceiptOnly(); },
        }, busy ? "Checking…" : "Refresh status"),
      );
    } else if (mode === "receipt") {
      const affected = reviewData?.affected ?? [];
      if (bannerText) {
        nodes.push(h("div", { class: "conn-callout is-warn", role: "alert" }, h("p", null, bannerText)));
      }
      nodes.push(h("p", { class: "conn-summary" }, p.summary));
      if (p.state === "saved") {
        const receiptLabel = p.edited ? "Saved with owner edits" : "Saved";
        nodes.push(
          h("div", { class: "conn-callout is-ok", role: "status" },
            h("strong", null, `${clientLabel(p.client)} sees “${receiptLabel}”.`),
            h("p", null, "Vault members and Peers agents can read the saved change. Regular file sync still applies.")),
          h("div", { class: "conn-callout is-info" },
            h("strong", null, "Sharing paused for this note"),
            h("p", null, affected.length
              ? `Sharing paused on: ${affected.join(", ")}. Review the resulting text in Settings → Connections before sharing again.`
              : "Review and share the updated note separately in Settings → Connections if you want an outside assistant to read it.")),
        );
      } else if (p.state === "reverted") {
        nodes.push(
          h("div", { class: "conn-callout is-warn", role: "status" },
            h("strong", null, `${clientLabel(p.client)} sees “Reverted”.`),
            h("p", null, "Sharing stays paused for this note. Earlier reads cannot be recalled, and this proposal cannot be applied again.")),
        );
      } else if (p.state === "declined") {
        nodes.push(
          h("div", { class: "conn-callout", role: "status" },
            h("p", null, "No file was changed. Existing shares stay as they were.")),
        );
      } else if (p.state === "uncertain") {
        nodes.push(
          h("div", { class: "conn-callout is-danger", role: "alert" },
            h("strong", null, "Local check required"),
            h("p", null, "The final write outcome could not be verified. Open the source note to confirm its contents before making another edit.")),
        );
      } else {
        nodes.push(
          h("div", { class: "conn-callout", role: "status" },
            h("p", null, `Status: ${proposalStateLabel(p.state, p.edited)}. No further action can be applied from this preview.`)),
        );
      }

      const otherCompeting = (reviewData?.competing ?? []).filter((c) => c.id !== p.id && c.state === "pending");
      if (p.state === "declined" && otherCompeting.length) {
        nodes.push(
          h("div", { class: "conn-competing" },
            h("p", { class: "conn-label" }, "Other pending proposals for this note"),
            ...otherCompeting.map((c) => h("div", { class: "conn-competing-row" },
              h("div", { class: "conn-competing-info" },
                h("strong", null, connectionTitle(c.client, c.label)),
                h("span", null, c.summary)),
              h("button", {
                type: "button",
                class: "btn small conn-btn",
                disabled: busy,
                onclick: () => { if (!busy && !closed) void fetchReview(c); },
              }, "Review")))),
        );
      }

      footNodes.push(
        h("button", { type: "button", class: "btn conn-btn", onclick: () => openSource(p.path) }, "Open source"),
      );
      if (p.state === "saved") {
        footNodes.push(
          h("button", { type: "button", class: "btn conn-btn", onclick: openConnections }, "Review sharing"),
        );
      }
      if (p.state === "saved" && p.can_undo) {
        footNodes.push(
          h("button", {
            type: "button",
            class: "btn danger conn-btn",
            disabled: busy,
            onclick: async (e: Event) => {
              if (busy || closed) return;
              const btn = e.currentTarget as HTMLButtonElement;
              const seq = reqSeq;
              busy = true;
              try {
                await runGuardedUndo(p, {
                  button: btn,
                  registerConfirm: registerNestedConfirm,
                  isAborted: () => closed || seq !== reqSeq,
                  onChanged: notifyChanged,
                  onUpdated: (next, info) => {
                    if (closed || seq !== reqSeq) return;
                    busy = false;
                    if (next) activeProposal = next;
                    bannerText = info.conflict ?? info.ambiguous ?? "";
                    render();
                    focusTitle();
                  },
                });
              } finally {
                if (busy) {
                  busy = false;
                  if (!closed) render();
                }
              }
            },
          }, icon("undo", 15), "Undo edit"),
        );
      }
      if (p.state === "uncertain" || p.state === "applying") {
        footNodes.push(
          h("button", {
            type: "button",
            class: "btn conn-btn",
            disabled: busy,
            onclick: () => { if (!busy && !closed) void refreshReceiptOnly(); },
          }, "Refresh status"),
        );
      }
      footNodes.push(
        h("button", { type: "button", class: "btn conn-btn", onclick: close }, "Done"),
      );
    } else if (reviewData) {
      // mode === "ready"
      const r = reviewData;
      if (bannerText) {
        nodes.push(h("div", { class: "conn-callout is-danger", role: "alert" }, h("p", null, bannerText)));
      }
      nodes.push(
        h("p", { class: "conn-summary" }, r.proposal.summary),
        r.proposal.reason ? h("p", { class: "conn-reason" }, `Reason from ${clientLabel(r.proposal.client)}: “${r.proposal.reason}”`) : null,
      );

      const competing = r.competing.filter((c) => c.id !== r.proposal.id);
      if (competing.length) {
        nodes.push(
          h("div", { class: "conn-callout is-warn conn-competing" },
            h("strong", null, competing.length === 1
              ? "1 competing proposal on this note"
              : `${competing.length} competing proposals on this note`),
            h("p", null, "Applying one proposal makes every other preview for this note outdated."),
            ...competing.map((c) => h("div", { class: "conn-competing-row" },
              h("div", { class: "conn-competing-info" },
                h("strong", null, connectionTitle(c.client, c.label)),
                h("span", null, c.summary)),
              h("button", {
                type: "button",
                class: "btn small conn-btn",
                disabled: busy,
                onclick: () => { if (!busy && !closed) void fetchReview(c); },
              }, "Compare")))),
        );
      }

      nodes.push(renderDiff(r.before, r.after));

      if (isRevised && r.original !== undefined) {
        nodes.push(
          h("div", { class: "conn-original" },
            h("div", { class: "conn-original-head" },
              h("strong", null, "Original suggestion"),
              h("button", {
                type: "button",
                class: "btn quiet small conn-inline-btn",
                disabled: busy,
                onclick: () => { if (!busy && !closed) void fetchReview(r.proposal); },
              }, "Use original")),
            h("p", { class: "conn-original-text" }, r.original),
            h("p", { class: "conn-muted" },
              `${clientLabel(r.proposal.client)} will see “Saved with owner edits”, without your revised text.`)),
        );
      }

      if (editing && canEditProposalKind(r.kind)) {
        const errorLine = h("p", { class: "conn-error", role: "alert", hidden: !draftError }, draftError);
        const inputEl = r.kind === "reschedule"
          ? h("input", {
              type: "date",
              class: "field conn-input",
              value: draftValue,
              autocomplete: "off",
              "aria-label": "Scheduled date (YYYY-MM-DD)",
              oninput: (e: Event) => {
                draftValue = (e.currentTarget as HTMLInputElement).value;
                draftError = "";
                errorLine.hidden = true;
              },
              onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") e.preventDefault(); },
            }) as HTMLInputElement
          : r.kind === "task"
            ? h("input", {
                type: "text",
                class: "field conn-input",
                value: draftValue,
                autocomplete: "off",
                "aria-label": "Revised task text",
                oninput: (e: Event) => {
                  draftValue = (e.currentTarget as HTMLInputElement).value;
                  draftError = "";
                  errorLine.hidden = true;
                },
                onkeydown: (e: KeyboardEvent) => { if (e.key === "Enter") e.preventDefault(); },
              }) as HTMLInputElement
            : h("textarea", {
                class: "field conn-textarea",
                rows: 4,
                value: draftValue,
                autocomplete: "off",
                "aria-label": "Revised note draft",
                oninput: (e: Event) => {
                  draftValue = (e.currentTarget as HTMLTextAreaElement).value;
                  draftError = "";
                  errorLine.hidden = true;
                },
              }) as HTMLTextAreaElement;
        if (r.kind === "note") (inputEl as HTMLTextAreaElement).value = draftValue;
        const previewBtn = h("button", {
          type: "button",
          class: "btn conn-commit conn-btn",
          disabled: busy,
          onclick: () => {
            if (busy || closed) return;
            const check = validateProposalEdit(r.kind, draftValue);
            if (!check.ok) {
              draftError = check.error;
              errorLine.textContent = check.error;
              errorLine.hidden = false;
              inputEl.focus();
              return;
            }
            const nextEdit = r.original !== undefined && check.value === r.original ? undefined : check.value;
            void fetchReview(r.proposal, nextEdit);
          },
        }, "Preview edit") as HTMLButtonElement;
        nodes.push(
          h("div", { class: "conn-editor" },
            h("label", { class: "conn-label" },
              r.kind === "reschedule" ? "Change scheduled date (YYYY-MM-DD)"
                : r.kind === "task" ? "Edit proposed task (single line)"
                : "Edit proposed note (single line)"),
            inputEl,
            h("p", { class: "conn-muted" },
              "Preview your edit before applying it. The assistant won’t see your revision."),
            errorLine,
            h("div", { class: "conn-editor-actions" },
              h("button", {
                type: "button",
                class: "btn conn-btn",
                onclick: () => { editing = false; draftError = ""; render(); focusTitle(); },
              }, "Cancel edit"),
              previewBtn)),
        );
        queueMicrotask(() => { if (!closed && inputEl.isConnected) inputEl.focus(); });
      } else {
        nodes.push(
          h("div", { class: "conn-audience" },
            h("p", null, "Vault members and Peers agents can read saved changes. Regular file sync still applies."),
            h("p", null, r.affected.length
              ? `Saving pauses sharing for this note on: ${r.affected.join(", ")}. You can review and re-share afterward in Settings → Connections.`
              : "Sharing the updated note with any outside assistant is a separate step in Settings → Connections.")),
        );
      }

      if (!editing) {
        footNodes.push(
          h("button", {
            type: "button",
            class: "btn conn-btn",
            disabled: busy,
            onclick: () => void declineProposal(),
          }, "Decline"),
        );
        if (canEditProposalKind(r.kind)) {
          footNodes.push(
            h("button", {
              type: "button",
              class: "btn conn-btn",
              disabled: busy,
              onclick: () => {
                editing = true;
                draftValue = reviewedEdit ?? r.original ?? "";
                draftError = "";
                render();
              },
            }, r.kind === "reschedule" ? "Change date" : "Edit draft"),
          );
        }
        footNodes.push(
          h("button", {
            type: "button",
            class: "btn conn-commit conn-btn",
            disabled: busy,
            onclick: () => void applyReviewed(),
          }, busy ? "Applying…" : "Apply this edit"),
        );
      }
    }

    replace(bodyHost, ...nodes);
    replace(footHost, ...footNodes);
  };

  const close = openModal((doClose) => {
    const shell = h("div", {
      class: "conn-modal conn-review-modal",
      dataset: { connModal: "review" },
      onkeydown: (e: KeyboardEvent) => {
        // Explicit owner action only: never let Enter anywhere in the review modal submit Apply.
        if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement) && !(e.target instanceof HTMLTextAreaElement)) {
          e.preventDefault();
        }
      },
    },
      modalHeader("Review proposal", doClose, (el) => { titleEl = el; }),
      bodyHost,
      footHost);
    return shell;
  }, {
    label: "Review assistant proposal",
    onClose: () => {
      closed = true;
      reqSeq++;
      activeConfirmClose?.();
      activeConfirmClose = null;
      reviewData = null;
      reviewedEdit = undefined;
      draftValue = "";
      draftError = "";
      bannerText = "";
      clearInputsIn(bodyHost);
      replace(bodyHost);
      replace(footHost);
      stopOwnerWatch?.();
      stopOwnerWatch = null;
      stopRouteWatch?.();
      stopRouteWatch = null;
      opts.onClosed?.();
    },
  });

  const initialRoute = store.get().route;
  stopOwnerWatch = watchOwnerAccess(close);
  stopRouteWatch = store.on(["route"], (cur) => {
    if (closed) return;
    if (cur.route.view !== initialRoute.view) close();
  });
  if (mode === "loading") {
    void fetchReview(initialProposal);
    focusTitle();
  } else {
    render();
    focusTitle();
  }
  return close;
}

// ------------------------------------------------------------------ Link Assistant modal

function openLinkModal(
  onCreated: (created: LinkResponse & { client: ConnectionClient; label: string }) => void,
  onClosed?: () => void,
): () => void {
  let client: ConnectionClient = "claude";
  let daysValue = 7;
  let limitValue = 100;
  let submitting = false;
  let closed = false;
  let titleEl: HTMLHeadingElement | null = null;

  const callbackText = h("p", { class: "conn-sub-meta" }, `OAuth callback host: ${clientCallbackHost(client)}`);
  const caveatText = h("p", { class: "conn-caveat-text" }, clientScopeCaveat(client));
  const errorBox = h("p", { class: "conn-error", role: "alert", hidden: true });

  const clientButtons: { value: ConnectionClient; el: HTMLButtonElement }[] = [
    { value: "claude", el: h("button", { type: "button", class: "conn-choice", role: "radio", "aria-checked": "true" }, "Claude") as HTMLButtonElement },
    { value: "grok", el: h("button", { type: "button", class: "conn-choice", role: "radio", "aria-checked": "false" }, "Grok Bot") as HTMLButtonElement },
  ];
  const syncClient = (next: ConnectionClient): void => {
    client = next;
    for (const item of clientButtons) {
      item.el.setAttribute("aria-checked", String(item.value === client));
    }
    callbackText.textContent = `OAuth callback host: ${clientCallbackHost(client)}`;
    caveatText.textContent = clientScopeCaveat(client);
  };
  for (const item of clientButtons) {
    item.el.onclick = () => syncClient(item.value);
  }

  const labelInput = h("input", {
    type: "text",
    class: "field conn-input",
    maxlength: "60",
    autocomplete: "off",
    placeholder: "e.g. Personal Claude or Work Grok",
    "aria-label": "Account label",
    oninput: () => { errorBox.hidden = true; },
  }) as HTMLInputElement;

  const daysInput = h("input", {
    type: "number",
    class: "field conn-input conn-num",
    min: "1",
    max: "30",
    step: "1",
    value: String(daysValue),
    "aria-label": "Expires in days (1 to 30)",
    oninput: () => { daysValue = Number(daysInput.value); errorBox.hidden = true; syncPresetState(); },
  }) as HTMLInputElement;

  const limitInput = h("input", {
    type: "number",
    class: "field conn-input conn-num",
    min: "1",
    max: "1000",
    step: "1",
    value: String(limitValue),
    "aria-label": "Daily request limit (1 to 1000)",
    oninput: () => { limitValue = Number(limitInput.value); errorBox.hidden = true; syncPresetState(); },
  }) as HTMLInputElement;

  const dayPresets = [7, 14, 30].map((d) =>
    h("button", {
      type: "button",
      class: "conn-chip",
      "aria-pressed": String(d === daysValue),
      onclick: () => { daysValue = d; daysInput.value = String(d); syncPresetState(); },
    }, `${d} days`) as HTMLButtonElement);

  const limitPresets = [50, 100, 250, 500].map((n) =>
    h("button", {
      type: "button",
      class: "conn-chip",
      "aria-pressed": String(n === limitValue),
      onclick: () => { limitValue = n; limitInput.value = String(n); syncPresetState(); },
    }, `${n}/day`) as HTMLButtonElement);

  const syncPresetState = (): void => {
    [7, 14, 30].forEach((d, i) => dayPresets[i]!.setAttribute("aria-pressed", String(daysValue === d)));
    [50, 100, 250, 500].forEach((n, i) => limitPresets[i]!.setAttribute("aria-pressed", String(limitValue === n)));
  };

  let stopOwnerWatch: (() => void) | null = null;

  const submit = async (btn: HTMLButtonElement): Promise<void> => {
    if (submitting || closed || !canUseConnections(store.get())) return;
    const check = validateLinkInput({
      client,
      label: labelInput.value,
      days: Number(daysInput.value),
      limit: Number(limitInput.value),
    });
    if (!check.ok) {
      errorBox.textContent = check.error;
      errorBox.hidden = false;
      return;
    }
    errorBox.hidden = true;
    submitting = true;
    try {
      await withButtonLoading(btn, async () => {
        try {
          const res = await api.post<LinkResponse>("/api/connections/link", check.value);
          if (closed) return;
          close();
          onCreated({ ...res, client: check.value.client, label: check.value.label });
        } catch (err) {
          if (closed) return;
          const info = classifyConnectionError(err);
          errorBox.textContent = info.message;
          errorBox.hidden = false;
        }
      }, "Creating…");
    } finally {
      submitting = false;
    }
  };

  const close = openModal((doClose) => {
    const createBtn = h("button", {
      type: "button",
      class: "btn conn-commit conn-btn",
      onclick: (e: Event) => void submit(e.currentTarget as HTMLButtonElement),
    }, "Create one-time code") as HTMLButtonElement;

    return h("div", { class: "conn-modal conn-link-modal", dataset: { connModal: "link" } },
      modalHeader("Link an outside assistant", doClose, (el) => { titleEl = el; }),
      h("div", { class: "conn-modal-body" },
        h("div", { class: "conn-field" },
          h("span", { class: "conn-label" }, "Assistant"),
          h("div", { class: "conn-choice-row", role: "radiogroup", "aria-label": "Assistant" },
            clientButtons.map((b) => b.el))),
        h("div", { class: "conn-field" },
          h("label", { class: "conn-label" }, "Account label (1–60 characters)"),
          labelInput,
          h("p", { class: "conn-muted" }, "Helps you tell accounts apart in Settings and review cards.")),
        h("div", { class: "conn-field-split" },
          h("div", { class: "conn-field" },
            h("label", { class: "conn-label" }, "Grant expiry (1–30 days)"),
            daysInput,
            h("div", { class: "conn-chip-row" }, dayPresets)),
          h("div", { class: "conn-field" },
            h("label", { class: "conn-label" }, "Daily request limit (1–1000)"),
            limitInput,
            h("div", { class: "conn-chip-row" }, limitPresets))),
        h("div", { class: "conn-callout is-info" },
          h("strong", null, "Before you link"),
          callbackText,
          caveatText,
          h("p", null, "Have the connector settings ready. You’ll have 10 minutes to set up a private OAuth client and use the one-time code. No notes are shared by linking.")),
        errorBox),
      h("div", { class: "conn-modal-foot" },
        h("button", { type: "button", class: "btn conn-btn", onclick: doClose }, "Cancel"),
        createBtn));
  }, {
    label: "Link an outside assistant",
    onClose: () => {
      closed = true;
      labelInput.value = "";
      stopOwnerWatch?.();
      stopOwnerWatch = null;
      onClosed?.();
    },
  });

  stopOwnerWatch = watchOwnerAccess(close);
  queueMicrotask(() => { if (!closed) (labelInput.isConnected ? labelInput : titleEl)?.focus(); });
  return close;
}

// ------------------------------------------------------------------ Renew / Limit modal

function openRenewModal(
  conn: ConnectionRecord,
  onDone: () => Promise<void> | void,
  onClosed?: () => void,
): () => void {
  const remainingDays = Math.max(1, Math.min(30, Math.ceil((conn.expires_at - Date.now()) / 86_400_000) || 7));
  let daysValue = remainingDays;
  let limitValue = Math.max(1, Math.min(1000, Math.round(conn.limit) || 100));
  let submitting = false;
  let closed = false;
  let stopOwnerWatch: (() => void) | null = null;

  const errorBox = h("p", { class: "conn-error", role: "alert", hidden: true });
  const daysInput = h("input", {
    type: "number",
    class: "field conn-input conn-num",
    min: "1",
    max: "30",
    step: "1",
    value: String(daysValue),
    "aria-label": "Days from today (1 to 30)",
    oninput: () => { daysValue = Number(daysInput.value); errorBox.hidden = true; syncPresets(); },
  }) as HTMLInputElement;
  const limitInput = h("input", {
    type: "number",
    class: "field conn-input conn-num",
    min: "1",
    max: "1000",
    step: "1",
    value: String(limitValue),
    "aria-label": "Daily request limit (1 to 1000)",
    oninput: () => { limitValue = Number(limitInput.value); errorBox.hidden = true; syncPresets(); },
  }) as HTMLInputElement;

  const dayPresets = [7, 14, 30].map((d) =>
    h("button", {
      type: "button",
      class: "conn-chip",
      "aria-pressed": String(d === daysValue),
      onclick: () => { daysValue = d; daysInput.value = String(d); syncPresets(); },
    }, `${d} days`) as HTMLButtonElement);

  const limitPresets = [50, 100, 250, 500].map((n) =>
    h("button", {
      type: "button",
      class: "conn-chip",
      "aria-pressed": String(n === limitValue),
      onclick: () => { limitValue = n; limitInput.value = String(n); syncPresets(); },
    }, `${n}/day`) as HTMLButtonElement);

  const syncPresets = (): void => {
    [7, 14, 30].forEach((d, i) => dayPresets[i]!.setAttribute("aria-pressed", String(daysValue === d)));
    [50, 100, 250, 500].forEach((n, i) => limitPresets[i]!.setAttribute("aria-pressed", String(limitValue === n)));
  };

  const submit = async (btn: HTMLButtonElement): Promise<void> => {
    if (submitting || closed || !canUseConnections(store.get())) return;
    const check = validateRenewInput({ days: Number(daysInput.value), limit: Number(limitInput.value) });
    if (!check.ok) {
      errorBox.textContent = check.error;
      errorBox.hidden = false;
      return;
    }
    errorBox.hidden = true;
    submitting = true;
    try {
      await withButtonLoading(btn, async () => {
        try {
          await api.post("/api/connections/renew", { id: conn.id, ...check.value });
          if (closed) return;
          toast("Grant updated");
          close();
          await onDone();
        } catch (err) {
          if (closed) return;
          errorBox.textContent = classifyConnectionError(err).message;
          errorBox.hidden = false;
        }
      }, "Saving…");
    } finally {
      submitting = false;
    }
  };

  const title = `Renew ${connectionTitle(conn.client, conn.label)}`;
  const close = openModal((doClose) => h("div", { class: "conn-modal conn-renew-modal", dataset: { connModal: "renew" } },
    modalHeader(title, doClose),
    h("div", { class: "conn-modal-body" },
      h("p", { class: "conn-muted" },
        "Set a new expiry from today and daily request limit. Shared notes stay as they are."),
      h("div", { class: "conn-field-split" },
        h("div", { class: "conn-field" },
          h("label", { class: "conn-label" }, "Expiry (1–30 days)"),
          daysInput,
          h("div", { class: "conn-chip-row" }, dayPresets)),
        h("div", { class: "conn-field" },
          h("label", { class: "conn-label" }, "Daily request limit (1–1000)"),
          limitInput,
          h("div", { class: "conn-chip-row" }, limitPresets))),
      errorBox),
    h("div", { class: "conn-modal-foot" },
      h("button", { type: "button", class: "btn conn-btn", onclick: doClose }, "Cancel"),
      h("button", {
        type: "button",
        class: "btn conn-commit conn-btn",
        onclick: (e: Event) => void submit(e.currentTarget as HTMLButtonElement),
      }, "Save grant"))), {
    label: title,
    onClose: () => {
      closed = true;
      stopOwnerWatch?.();
      stopOwnerWatch = null;
      onClosed?.();
    },
  });

  stopOwnerWatch = watchOwnerAccess(close);
  return close;
}

// ------------------------------------------------------------------ Source Picker & Share Preview modal

type ShareModalInitial = {
  path?: string;
  heading?: number;
  label?: string;
};

function openShareModal(
  conn: ConnectionRecord | null,
  initial: ShareModalInitial,
  onShared: () => Promise<void> | void,
  onClosed?: () => void,
): () => void {
  const reviewShare = conn && initial.path && initial.label
    ? { path: initial.path, heading: initial.heading, label: initial.label }
    : null;
  let notes: ShareableNote[] = collectShareableNotes(store.get().tree);
  let treeLoading = !store.get().tree;
  let treeError = "";
  let query = "";
  let selectedPath = initial.path ?? "";
  let selectedHeading: number | undefined = initial.heading;
  let outlinePath = "";
  let outlineHeadings: PreviewHeading[] | null = null;
  let preview: SharePreview | PrivateExcerpt | null = null;
  let previewLoading = false;
  let previewError = "";
  // Explicit public label required for new shares (blank by default, never auto-filled from path);
  // keep the existing public label only when reviewing that exact share (#33, #35).
  let labelText = initialShareLabel(
    reviewShare,
    initial.path ? { path: initial.path, heading: initial.heading } : undefined,
  );
  // Read-only by default (#35): capture and task changes always start unchecked.
  let allowCapture = false;
  let allowChanges = false;
  let shareError = "";
  let submitting = false;
  let previewSeq = 0;
  let closed = false;
  let activeConfirmClose: (() => void) | null = null;
  let stopOwnerWatch: (() => void) | null = null;
  let titleEl: HTMLHeadingElement | null = null;

  const pickerList = h("div", { class: "conn-picker-list", role: "listbox", "aria-label": "Vault notes" });
  const pickerCount = h("span", { class: "conn-sub-meta" });
  const previewHost = h("div", { class: "conn-share-preview" });
  const footHost = h("div", { class: "conn-modal-foot" });
  const searchInput = h("input", {
    type: "search",
    class: "field conn-input",
    placeholder: "Search .org and .md notes…",
    autocomplete: "off",
    "aria-label": "Filter vault notes",
    oninput: () => {
      query = searchInput.value;
      renderPickerList();
    },
  }) as HTMLInputElement;

  const existingByPath = new Map<string, ConnectionShare>();
  for (const s of conn?.shares ?? []) existingByPath.set(s.path, s);

  const registerNestedConfirm = (closer: () => void): (() => void) => {
    activeConfirmClose?.();
    activeConfirmClose = closer;
    return () => {
      if (activeConfirmClose === closer) activeConfirmClose = null;
    };
  };

  const resetDraftForSelectionChange = (): void => {
    activeConfirmClose?.();
    activeConfirmClose = null;
    allowCapture = false;
    allowChanges = false;
    labelText = "";
    shareError = "";
  };

  const loadPreview = async (path: string, heading?: number): Promise<void> => {
    if (closed) return;
    const seq = ++previewSeq;
    selectedPath = path;
    selectedHeading = heading;
    preview = null;
    previewLoading = true;
    previewError = "";
    shareError = "";
    renderPickerList();
    renderPreview();
    if (!conn) {
      layout.scrollTop = 0;
      // Dismiss the phone keyboard. The excerpt should be visible on arrival.
      titleEl?.focus({ preventScroll: true });
    }
    try {
      const res = conn
        ? await api.post<SharePreview>("/api/connections/preview", {
            id: conn.id,
            path,
            ...(heading !== undefined ? { heading } : {}),
          })
        : await api.post<PrivateExcerpt>("/api/connections/inspect", {
            path,
            ...(heading !== undefined ? { heading } : {}),
          });
      if (closed || seq !== previewSeq) return;
      preview = res;
      previewLoading = false;
      if (res.heading === undefined) {
        outlinePath = res.path;
        outlineHeadings = [...res.headings];
      } else if (outlinePath !== res.path) {
        outlinePath = res.path;
        outlineHeadings = null;
      }
      if (!("version" in res) || !(res as SharePreview).writable) {
        allowCapture = false;
        allowChanges = false;
      }
      renderPreview();
    } catch (err) {
      if (closed || seq !== previewSeq) return;
      previewLoading = false;
      previewError = classifyConnectionError(err).message;
      renderPreview();
    }
  };

  const renderPickerList = (): void => {
    if (treeLoading) {
      pickerCount.textContent = "Loading notes…";
      replace(pickerList, skeletonLines(["86%", "72%", "80%"], { compact: true, label: "Loading vault notes" }));
      return;
    }
    if (treeError) {
      pickerCount.textContent = "";
      replace(pickerList,
        h("div", { class: "conn-callout is-danger" },
          h("p", null, treeError),
          h("button", {
            type: "button",
            class: "btn small conn-btn",
            onclick: () => void ensureTree(),
          }, "Try again")));
      return;
    }
    const filtered = filterShareableNotes(notes, query);
    pickerCount.textContent = query.trim()
      ? `Showing ${filtered.length} of ${notes.length} notes`
      : `${notes.length} ${notes.length === 1 ? "note" : "notes"} available`;
    if (!filtered.length) {
      replace(pickerList,
        h("p", { class: "conn-muted conn-empty-small" },
          notes.length ? "No notes match your search." : "No .org or .md notes are visible in this vault."));
      return;
    }
    replace(pickerList, ...filtered.map((note) => {
      const existing = existingByPath.get(note.path);
      const selected = note.path === selectedPath;
      return h("button", {
        type: "button",
        role: "option",
        "aria-selected": String(selected),
        class: ["conn-picker-item", selected && "is-selected"],
        dataset: { sharePath: note.path },
        onclick: () => {
          if (submitting || closed) return;
          if (note.path === selectedPath && selectedHeading === undefined && !previewError) return;
          resetDraftForSelectionChange();
          if (note.path !== outlinePath) {
            outlinePath = "";
            outlineHeadings = null;
          }
          void loadPreview(note.path, undefined);
        },
      },
        h("span", { class: "conn-picker-main" },
          h("strong", null, note.title),
          h("small", null, note.folder)),
        existing
          ? statusPill(existing.state === "outdated" ? "Paused" : "Shared", existing.state === "outdated" ? "warn" : "ok")
          : null);
    }));
  };

  const doShare = async (btn: HTMLButtonElement): Promise<void> => {
    if (submitting || closed || !conn || !preview || !("version" in preview) || previewLoading) return;
    const seq = previewSeq;
    const target = preview;
    const labelCheck = validateShareLabel(labelText);
    if (!labelCheck.ok) {
      shareError = labelCheck.error;
      renderPreview();
      previewHost.querySelector<HTMLInputElement>('input[aria-label="Public label"]')?.focus();
      return;
    }
    const capture = target.writable ? allowCapture : false;
    const changes = target.writable ? allowChanges : false;
    const conflicts = shareConflicts(conn.shares, target.path, capture);
    const recipientTitle = connectionTitle(conn.client, conn.label);

    submitting = true;
    btn.disabled = true;
    try {
      if (conflicts.samePath) {
        const extra = conflicts.replacedCapture
          ? ` Capture proposals will also move from “${conflicts.replacedCapture.label}” to this share.`
          : "";
        const ok = await openTrackedConfirm({
          title: "Replace existing share?",
          text: `“${conflicts.samePath.label}” is already shared with ${recipientTitle} for this note. Saving replaces it with the exact version shown in the preview as “${labelCheck.value}”.${extra}`,
          confirm: "Replace share",
          register: registerNestedConfirm,
        });
        if (!ok || closed || seq !== previewSeq || preview !== target || !canUseConnections(store.get())) return;
      } else if (conflicts.replacedCapture) {
        const ok = await openTrackedConfirm({
          title: "Move capture destination?",
          text: `Each account has at most one capture destination. Enabling capture here for ${recipientTitle} will turn off capture on “${conflicts.replacedCapture.label}”.`,
          confirm: "Share and move capture",
          register: registerNestedConfirm,
        });
        if (!ok || closed || seq !== previewSeq || preview !== target || !canUseConnections(store.get())) return;
      }

      shareError = "";
      btn.disabled = false;
      await withButtonLoading(btn, async () => {
        try {
          await api.post("/api/connections/share", {
            id: conn.id,
            path: target.path,
            ...(target.heading !== undefined ? { heading: target.heading } : {}),
            label: labelCheck.value,
            capture,
            changes,
            version: target.version,
          });
          if (closed || seq !== previewSeq) return;
          toast(`Shared with ${recipientTitle}`);
          close();
          await onShared();
        } catch (err) {
          if (closed || seq !== previewSeq) return;
          shareError = classifyConnectionError(err).message;
          renderPreview();
        }
      }, "Sharing…");
    } finally {
      submitting = false;
      if (!closed && btn.isConnected) btn.disabled = !preview || previewLoading;
    }
  };

  const renderPreview = (): void => {
    if (closed) return;
    layout.classList.toggle("is-inspecting", !conn && !!selectedPath);
    const shareBtn = h("button", {
      type: "button",
      class: "btn conn-commit conn-btn",
      disabled: !preview || previewLoading || submitting,
      onclick: (e: Event) => void doShare(e.currentTarget as HTMLButtonElement),
    }, "Share this preview") as HTMLButtonElement;
    replace(footHost,
      h("button", { type: "button", class: "btn conn-btn", onclick: close }, conn ? "Cancel" : "Close preview"),
      conn ? shareBtn : null);

    if (!selectedPath) {
      replace(previewHost,
        h("div", { class: "conn-empty-card" },
          h("strong", null, "Choose a note to preview"),
          h("p", null, conn
            ? `Review the exact text and task details ${connectionTitle(conn.client, conn.label)} will be able to read.`
            : "Open an Org or Markdown note, then choose a section. This preview stays between this device and Peers.")));
      return;
    }

    if (previewLoading) {
      clearInputsIn(previewHost);
      replace(previewHost,
        h("p", { class: "conn-path" }, selectedPath),
        skeletonLines(["90%", "76%", "84%", "62%"], { label: "Loading exact share preview" }));
      return;
    }

    if (previewError || !preview) {
      clearInputsIn(previewHost);
      replace(previewHost,
        h("div", { class: "conn-callout is-danger", role: "alert" },
          h("strong", null, "Couldn’t preview this note"),
          h("p", null, previewError || "Try choosing another note or reload the preview.")),
        h("button", {
          type: "button",
          class: "btn small conn-btn",
          onclick: () => void loadPreview(selectedPath, selectedHeading),
        }, "Try again"));
      return;
    }

    const p = preview;
    const scopeHeadings = mergeOutlineHeadings(outlinePath === p.path ? outlineHeadings : null, p.headings);
    const scopeSelect = h("select", {
      class: "field conn-input",
      "aria-label": conn ? "Section to share" : "Section to preview",
      onchange: () => {
        if (submitting || closed) {
          scopeSelect.value = p.heading === undefined ? "" : String(p.heading);
          return;
        }
        const val = scopeSelect.value;
        const nextHeading = val === "" ? undefined : Number(val);
        if (nextHeading === selectedHeading && !previewError) return;
        resetDraftForSelectionChange();
        void loadPreview(p.path, nextHeading);
      },
    },
      h("option", { value: "", selected: p.heading === undefined }, "Whole note"),
      ...scopeHeadings.map((hd) =>
        h("option", { value: String(hd.line), selected: p.heading === hd.line },
          `Line ${hd.line} · ${hd.title}`))) as HTMLSelectElement;

    if (!conn || !("version" in p)) {
      clearInputsIn(previewHost);
      const excerpt = h("textarea", {
        class: "field conn-textarea conn-private-excerpt", rows: 9, "aria-label": "Private excerpt",
        "aria-describedby": "conn-private-hint",
        autocomplete: "off", spellcheck: "false", autocorrect: "off", autocapitalize: "none",
      }) as HTMLTextAreaElement;
      excerpt.value = p.text;
      replace(previewHost,
        h("div", { class: "conn-preview-meta" },
          h("span", { class: "conn-path" }, p.path),
          h("span", { class: "conn-sub-meta" }, `Lines ${p.start}–${p.end}`)),
        h("label", { class: "conn-field" }, h("span", { class: "conn-label" }, "Section"), scopeSelect),
        h("p", { class: "conn-private-hint", id: "conn-private-hint" },
          icon("lock", 16), h("span", null, "Nothing is sent. Edits disappear when you switch notes or sections, or leave this preview.")),
        excerpt,
        h("p", { class: "conn-muted" }, "Peers filters links, code and metadata. Check for names and other private details before copying."),
        h("button", { type: "button", class: "btn conn-btn", disabled: !p.text,
          onclick: () => { excerpt.focus(); excerpt.select(); } }, "Select text"),
        h("p", { class: "conn-muted" }, "Selection does not copy or send anything. Your clipboard may sync across devices if you copy it."));
      return;
    }

    const recipientTitle = connectionTitle(conn.client, conn.label);
    const callbackHost = clientCallbackHost(conn.client);
    const vaultTz = store.get().vault?.tz;
    const shareErrorEl = h("p", { class: "conn-error", role: "alert", hidden: !shareError }, shareError);
    const labelInput = h("input", {
      type: "text",
      class: "field conn-input",
      maxlength: "80",
      value: labelText,
      placeholder: "Choose a short public label (never uses path)",
      required: true,
      autocomplete: "off",
      "aria-label": "Public label",
      "aria-invalid": shareError && !validateShareLabel(labelText).ok ? "true" : undefined,
      oninput: () => {
        labelText = labelInput.value;
        shareError = "";
        shareErrorEl.hidden = true;
        labelInput.removeAttribute("aria-invalid");
      },
    }) as HTMLInputElement;

    const conflicts = shareConflicts(conn.shares, p.path, allowCapture);
    const otherCapture = conn.shares.find((s) => s.capture && s.path !== p.path);

    const captureCheck = h("input", {
      type: "checkbox",
      checked: p.writable && allowCapture,
      disabled: !p.writable,
      onchange: () => {
        allowCapture = captureCheck.checked;
      },
    }) as HTMLInputElement;

    const changesCheck = h("input", {
      type: "checkbox",
      checked: p.writable && allowChanges,
      disabled: !p.writable,
      onchange: () => {
        allowChanges = changesCheck.checked;
      },
    }) as HTMLInputElement;

    const taskNodes = p.tasks.length
      ? h("ul", { class: "conn-task-list" },
          ...p.tasks.map((t) => {
            const meta: string[] = [`Line ${t.line}`];
            if (t.scheduled) meta.push(`Scheduled ${t.scheduled}`);
            if (t.deadline) meta.push(`Deadline ${t.deadline}`);
            if (t.repeater) meta.push(`Repeats ${t.repeater}`);
            return h("li", { class: "conn-task-row" },
              h("div", { class: "conn-task-title" },
                t.todo ? h("span", { class: "conn-todo-badge" }, t.todo) : null,
                h("span", null, t.title)),
              h("span", { class: "conn-sub-meta" }, meta.join(" · ")));
          }))
      : h("p", { class: "conn-muted" }, "No open tasks in this selection.");

    clearInputsIn(previewHost);
    replace(previewHost,
      h("div", { class: "conn-callout is-info conn-recipient-banner" },
        h("div", { class: "conn-recipient-head" },
          h("span", { class: "conn-sub-meta" }, "Intended recipient"),
          h("strong", null, recipientTitle),
          callbackHost ? statusPill(`OAuth via ${callbackHost}`, "info") : null),
        h("p", { class: "conn-caveat-note" }, clientScopeCaveat(conn.client))),
      h("div", { class: "conn-preview-meta" },
        h("span", { class: "conn-path" }, p.path),
        h("span", { class: "conn-sub-meta" }, `Lines ${p.start}–${p.end}`)),
      p.warning
        ? h("div", { class: "conn-callout is-warn", role: "status" }, h("p", null, p.warning))
        : null,
      h("div", { class: "conn-field" },
        h("label", { class: "conn-label" }, "Scope"),
        scopeSelect),
      h("div", { class: "conn-field" },
        h("span", { class: "conn-label" }, `Exact text ${recipientTitle} will receive`),
        h("pre", { class: "conn-preview-text" }, p.text || "(This selection has no visible text.)")),
      h("div", { class: "conn-field" },
        h("span", { class: "conn-label" }, `Task metadata included (${p.tasks.length})`),
        taskNodes),
      h("div", { class: "conn-field" },
        h("label", { class: "conn-label" }, "Public label (required, 1–80 characters)"),
        labelInput,
        h("p", { class: "conn-muted" },
          `Shown to ${recipientTitle} instead of vault paths. Blank by default for new shares so file or folder names are never leaked.`)),
      h("fieldset", { class: "conn-perms" },
        h("legend", { class: "conn-label" }, "Permissions (read-only by default)"),
        h("p", { class: "conn-muted" }, `Read access is always included for ${recipientTitle} on the exact selection shown above.`),
        h("label", { class: ["conn-check-row", !p.writable && "is-disabled"] },
          captureCheck,
          h("span", null,
            h("strong", null, "Allow capture proposals"),
            h("small", null, otherCapture
              ? `Draft new notes or tasks for your review. Enabling here replaces “${otherCapture.label}” as this account’s capture destination.`
              : "Draft new notes or checkboxes for your review (at most one capture destination per account)."))),
        h("label", { class: ["conn-check-row", !p.writable && "is-disabled"] },
          changesCheck,
          h("span", null,
            h("strong", null, "Allow task change proposals"),
            h("small", null,
              "Propose completing a task or moving an existing Org SCHEDULED date for your review. "
                + "Enabling task changes also shares the vault time zone"
                + (vaultTz ? ` (${vaultTz}).` : ".")))),
        !p.writable
          ? h("p", { class: "conn-muted" },
              "Proposals are disabled for this selection (for example, read-only, source material, or matched by an automation trigger). It can still be shared read-only.")
          : null),
      conflicts.samePath
        ? h("div", { class: "conn-callout is-info" },
            h("p", null, `This note is already shared with ${recipientTitle} as “${conflicts.samePath.label}”. Sharing will ask to replace it.`))
        : null,
      shareErrorEl);
  };

  const ensureTree = async (): Promise<void> => {
    if (store.get().tree) {
      notes = collectShareableNotes(store.get().tree);
      treeLoading = false;
      treeError = "";
      renderPickerList();
      return;
    }
    treeLoading = true;
    treeError = "";
    renderPickerList();
    try {
      await loadTree();
      if (closed) return;
      notes = collectShareableNotes(store.get().tree);
      treeLoading = false;
      renderPickerList();
    } catch (err) {
      if (closed) return;
      treeLoading = false;
      treeError = classifyConnectionError(err).message;
      renderPickerList();
    }
  };

  const title = conn ? `Share with ${connectionTitle(conn.client, conn.label)}` : "Preview privately";
  const layout = h("div", { class: "conn-modal-body conn-share-layout" },
    h("div", { class: "conn-picker-col" },
      h("div", { class: "conn-picker-search" }, searchInput, pickerCount),
      pickerList),
    conn ? null : h("button", {
      type: "button", class: "btn quiet conn-btn conn-change-note",
      onclick: () => {
        // Invalidate even an inspection that is still loading. Keep the filter
        // so the owner can return to the same set of notes.
        previewSeq++;
        selectedPath = "";
        outlinePath = "";
        selectedHeading = undefined;
        preview = null;
        outlineHeadings = null;
        previewLoading = false;
        previewError = "";
        clearInputsIn(previewHost);
        renderPickerList();
        renderPreview();
        layout.scrollTop = 0;
        searchInput.focus({ preventScroll: true });
      },
    }, icon("chevronLeft", 16), "Change note"),
    previewHost);
  const close = openModal((doClose) => h("div", { class: "conn-modal conn-share-modal", dataset: { connModal: conn ? "share" : "inspect" } },
    modalHeader(title, doClose, (el) => { titleEl = el; }),
    layout,
    footHost), {
    label: title,
    onClose: () => {
      closed = true;
      previewSeq++;
      activeConfirmClose?.();
      activeConfirmClose = null;
      preview = null;
      labelText = "";
      shareError = "";
      outlinePath = "";
      outlineHeadings = null;
      clearInputsIn(previewHost);
      searchInput.value = "";
      replace(previewHost);
      replace(pickerList);
      replace(footHost);
      stopOwnerWatch?.();
      stopOwnerWatch = null;
      onClosed?.();
    },
  });

  stopOwnerWatch = watchOwnerAccess(close);
  void ensureTree();
  if (initial.path) {
    void loadPreview(initial.path, initial.heading);
  } else {
    renderPreview();
  }
  queueMicrotask(() => { if (!closed) (initial.path ? titleEl : searchInput)?.focus(); });
  return close;
}

// ------------------------------------------------------------------ Settings → Connections section

export type ConnectionsSectionHandle = {
  el: HTMLElement;
  /** Fetch /api/connections only when the Connections section is actively in use (#35). */
  onEnterSection: () => void;
  /** Clear credentials, modals, preview text and sensitive DOM immediately when leaving (#35). */
  onLeaveSection: () => void;
  dispose: () => void;
};

export function connectionsSection(opts: {
  onHint?: (text: string) => void;
  onProposalsChange?: () => void;
} = {}): ConnectionsSectionHandle {
  let disposed = false;
  let sectionActive = false;
  let sectionEpoch = 0;
  let actionBusy = false;
  let data: ConnectionsResponse | null = null;
  let loadError = "";
  let loadSeq = 0;

  // Kept strictly in closure memory; cleared on dismiss, section switch, expiry, background expiry, or account loss.
  let activeLink: (LinkResponse & { client: ConnectionClient; label: string }) | null = null;
  let activeLinkExpiryPill: HTMLElement | null = null;
  let linkExpiryTimer: number | undefined;
  const openModalClosers = new Set<() => void>();

  const linkCodeHost = h("div", { class: "conn-link-slot" });
  const bodyHost = h("div", { class: "conn-body" });

  const registerModalCloser = (closer: () => void): (() => void) => {
    openModalClosers.add(closer);
    return () => { openModalClosers.delete(closer); };
  };

  const openTracked = (factory: (onClosed: () => void) => () => void): void => {
    let ref: (() => void) | null = null;
    ref = factory(() => { if (ref) openModalClosers.delete(ref); });
    openModalClosers.add(ref);
  };

  const closeAllModals = (): void => {
    for (const closer of [...openModalClosers]) {
      openModalClosers.delete(closer);
      try { closer(); } catch { /* already closed */ }
    }
  };

  const clearActiveLink = (): void => {
    activeLink = null;
    activeLinkExpiryPill = null;
    if (linkExpiryTimer !== undefined) {
      clearTimeout(linkExpiryTimer);
      linkExpiryTimer = undefined;
    }
    replace(linkCodeHost);
  };

  const scheduleLinkExpiry = (): void => {
    if (linkExpiryTimer !== undefined) {
      clearTimeout(linkExpiryTimer);
      linkExpiryTimer = undefined;
    }
    if (disposed || !activeLink) return;
    const remaining = activeLink.expires_at - Date.now();
    if (remaining <= 0) {
      clearActiveLink();
      return;
    }
    linkExpiryTimer = window.setTimeout(() => {
      linkExpiryTimer = undefined;
      if (disposed || !activeLink) return;
      if (Date.now() >= activeLink.expires_at) clearActiveLink();
      else scheduleLinkExpiry();
    }, Math.min(remaining, 3_600_000));
  };

  const checkActiveLinkExpiry = (): void => {
    if (disposed || !activeLink) return;
    if (Date.now() >= activeLink.expires_at) {
      clearActiveLink();
      return;
    }
    if (activeLinkExpiryPill?.isConnected) {
      activeLinkExpiryPill.textContent = formatExpiry(activeLink.expires_at);
    }
  };

  const showActiveLink = (created: LinkResponse & { client: ConnectionClient; label: string }): void => {
    clearActiveLink();
    if (disposed || !sectionActive || !canUseConnections(store.get())) return;
    if (created.expires_at <= Date.now()) return;
    activeLink = created;
    scheduleLinkExpiry();
    renderActiveLink();
  };

  const renderActiveLink = (): void => {
    if (disposed || !activeLink) {
      replace(linkCodeHost);
      return;
    }
    if (Date.now() >= activeLink.expires_at) {
      clearActiveLink();
      return;
    }
    const item = activeLink;
    const callbackHost = clientCallbackHost(item.client);
    const heading = h("h3", { tabindex: -1 }, `Set up ${connectionTitle(item.client, item.label)}`) as HTMLHeadingElement;
    activeLinkExpiryPill = statusPill(formatExpiry(item.expires_at), "info");
    const credential = (label: string, value: string, secret = false) => {
      const display = h("code", { class: "conn-endpoint" }, secret ? "••••••••••••" : value);
      let revealed = false;
      const show = secret ? h("button", {
        type: "button", class: "btn small conn-btn", "aria-label": "Reveal client secret", "aria-pressed": "false",
        onclick: (e: Event) => {
          const button = e.currentTarget as HTMLButtonElement;
          revealed = !revealed;
          display.textContent = revealed ? value : "••••••••••••";
          button.setAttribute("aria-pressed", String(revealed));
          button.textContent = revealed ? "Hide" : "Show";
        },
      }, "Show") : null;
      return h("div", { class: "conn-copy-block" },
        h("span", { class: "conn-label" }, label),
        h("div", { class: "conn-copy-row" },
          display, show, h("button", {
            type: "button", class: "btn small conn-btn", "aria-label": "Copy " + label.toLowerCase(),
            onclick: async () => {
              const copied = await copyQuietly(value);
              toast(copied
                ? (secret ? `${label} copied — clipboard may sync across devices` : `${label} copied`)
                : "Couldn’t copy. Select the value instead.");
            },
          }, icon("copy", 14), "Copy")));
    };
    replace(linkCodeHost,
      h("section", {
        class: "conn-link-secret",
        role: "region",
        "aria-label": "One-time linking code",
        dataset: { connLinkCode: "active" },
      },
        h("div", { class: "conn-link-secret-head" },
          heading,
          activeLinkExpiryPill),
        h("p", { class: "conn-link-warn" },
          "Shown once. Put the client ID and secret only in your connector settings. Enter the one-time code only on the Peers authorization screen at this site. Never paste it into a chat."),
        h("p", { class: "conn-clipboard-note" },
          "Clipboard caution: copying credentials or the one-time code may save them to clipboard history or sync across your devices. Clear your clipboard after linking."),
        h("div", { class: "conn-copy-block" },
          h("span", { class: "conn-label" }, "Remote MCP connector address"),
          h("div", { class: "conn-copy-row" },
            h("code", { class: "conn-endpoint" }, item.endpoint),
            h("button", {
              type: "button",
              class: "btn small conn-btn",
              onclick: async () => {
                const copied = await copyQuietly(item.endpoint);
                toast(copied ? "Connector address copied" : "Couldn’t copy address — select it above");
              },
            }, icon("copy", 14), "Copy address"))),
        credential("Client ID", item.client_id),
        credential("Client secret", item.client_secret, true),
        h("div", { class: "conn-copy-block" },
          h("span", { class: "conn-label" }, "Single-use private link code"),
          h("div", { class: "conn-copy-row" },
            h("div", { class: "code-box conn-code-box", dataset: { connSecretCode: "1" } }, item.code),
            h("button", {
              type: "button",
              class: "btn small conn-btn",
              onclick: async () => {
                const copied = await copyQuietly(item.code);
                // Never repeat the linking code inside a toast or error message (#35).
                toast(copied ? "One-time code copied — clipboard may sync across devices" : "Couldn’t copy code — select it above");
              },
            }, icon("copy", 14), "Copy code"))),
        h("ol", { class: "conn-steps" },
          h("li", null, `In ${clientLabel(item.client)}, add a custom remote MCP connector with the address above.`),
          h("li", null, item.client === "claude"
            ? `Choose OAuth, then “Your own OAuth client”. Use the client ID and secret above. OAuth callback is restricted to ${callbackHost}.`
            : `Choose OAuth and use the client ID and secret above for a pre-registered client. OAuth callback is restricted to ${callbackHost}.`),
          h("li", null, "Check the Peers site and account before using the one-time code. If you didn’t start this, disconnect the pending link."),
          h("li", null, "Nothing is shared yet. Once linked, share specific notes or sections below.")),
        h("p", { class: "conn-caveat-note" }, clientScopeCaveat(item.client)),
        h("div", { class: "conn-link-secret-actions" },
          h("button", {
            type: "button",
            class: "btn conn-btn",
            onclick: () => {
              clearActiveLink();
              host.querySelector<HTMLElement>(".conn-toolbar button")?.focus();
            },
          }, "Done — hide code"))));
    queueMicrotask(() => { if (!disposed && heading.isConnected) heading.focus({ preventScroll: true }); });
  };

  const refresh = async (optsRefresh?: { notifyHome?: boolean }): Promise<void> => {
    if (disposed || !sectionActive || !canUseConnections(store.get())) return;
    checkActiveLinkExpiry();
    const seq = ++loadSeq;
    try {
      const res = await api.get<ConnectionsResponse>("/api/connections");
      if (disposed || !sectionActive || seq !== loadSeq) return;
      data = res;
      loadError = "";
      if (activeLink) {
        const match = res.connections.find((c) => c.id === activeLink!.id);
        if (!match || effectiveConnectionState(match) !== "pending" || Date.now() >= activeLink.expires_at) {
          clearActiveLink();
        }
      }
      opts.onHint?.(connectionsSectionHint(res));
      if (optsRefresh?.notifyHome) opts.onProposalsChange?.();
      render();
    } catch (err) {
      if (disposed || !sectionActive || seq !== loadSeq) return;
      const info = classifyConnectionError(err);
      loadError = info.message;
      if (!data) opts.onHint?.("Couldn’t load");
      render();
    }
  };

  const runAction = async (
    verb: "pause" | "resume" | "revoke" | "disconnect_all" | "unshare",
    payload: Record<string, string>,
    successMessage: string,
    clearLinkId?: string | "all",
  ): Promise<void> => {
    try {
      await api.post(`/api/connections/${verb}`, payload);
      if (disposed || !sectionActive) return;
      if (clearLinkId === "all" || (clearLinkId && activeLink?.id === clearLinkId)) {
        clearActiveLink();
      }
      toast(successMessage);
      await refresh({ notifyHome: true });
    } catch (err) {
      if (!disposed && sectionActive) fail(err);
    }
  };

  const runConfirmedAction = async (
    btn: HTMLButtonElement,
    confirmOpts: { title: string; text: string; confirm: string; danger?: boolean },
    loadingLabel: string,
    exec: () => Promise<void>,
  ): Promise<void> => {
    if (actionBusy || disposed || !sectionActive || !canUseConnections(store.get())) return;
    const epoch = sectionEpoch;
    actionBusy = true;
    btn.disabled = true;
    let ok = false;
    try {
      ok = await openTrackedConfirm({ ...confirmOpts, register: registerModalCloser });
      if (btn.isConnected) btn.disabled = false;
      if (!ok || disposed || !sectionActive || epoch !== sectionEpoch || !canUseConnections(store.get())) return;
      await withButtonLoading(btn, exec, loadingLabel);
    } finally {
      actionBusy = false;
      if (btn.isConnected && !btn.classList.contains("is-loading")) btn.disabled = false;
    }
  };

  const renderShareRow = (conn: ConnectionRecord, share: ConnectionShare): HTMLElement => {
    const scopeText = share.heading !== undefined ? `Line ${share.heading}` : "Whole note";
    const outdated = share.state === "outdated";
    const state = effectiveConnectionState(conn);
    return h("div", { class: ["conn-share-row", outdated && "is-outdated"], dataset: { shareId: share.id } },
      h("div", { class: "conn-share-info" },
        h("div", { class: "conn-share-top" },
          h("strong", null, share.label),
          statusPill(outdated ? "Paused — note changed" : "Current", outdated ? "warn" : "ok")),
        h("div", { class: "conn-share-sub" },
          h("button", {
            type: "button",
            class: "conn-path-link",
            onclick: () => go({ view: "page", path: share.path }),
          }, share.path),
          h("span", { class: "conn-dot-sep", "aria-hidden": "true" }, "·"),
          h("span", null, scopeText),
          h("span", { class: "conn-dot-sep", "aria-hidden": "true" }, "·"),
          h("span", null, sharePermissionsLabel(share)))),
      h("div", { class: "conn-share-actions" },
        state === "linked"
          ? h("button", {
              type: "button",
              class: ["btn small conn-btn", outdated && "conn-commit"],
              onclick: () => openTracked((onClosed) => openShareModal(
                conn,
                { path: share.path, heading: share.heading, label: share.label },
                () => refresh({ notifyHome: true }),
                onClosed,
              )),
            }, outdated ? "Review sharing" : "Update share")
          : null,
        h("button", {
          type: "button",
          class: "btn small quiet danger conn-btn",
          onclick: (e: Event) => void runConfirmedAction(
            e.currentTarget as HTMLButtonElement,
            {
              title: `Stop sharing “${share.label}”?`,
              text: `${connectionTitle(conn.client, conn.label)} will no longer read or propose edits for this note. Earlier reads cannot be recalled.`,
              confirm: "Stop sharing",
              danger: true,
            },
            "Stopping…",
            () => runAction("unshare", { id: conn.id, space_id: share.id }, "Stopped sharing"),
          ),
        }, "Stop sharing")));
  };

  const renderConnectionCard = (conn: ConnectionRecord): HTMLElement => {
    const state = effectiveConnectionState(conn);
    const title = connectionTitle(conn.client, conn.label);
    const ratio = usageRatio(conn.used, conn.limit);
    const pct = `${Math.round(ratio * 100)}%`;
    const metaParts: string[] = [];
    const expiryText = connectionExpiryText(conn);
    if (expiryText) metaParts.push(expiryText);
    metaParts.push(conn.last_read ? `Last read ${formatEpochAgo(conn.last_read)}` : "No reads yet");

    const actions: (Node | null)[] = [];
    if (state === "linked") {
      actions.push(
        h("button", {
          type: "button",
          class: "btn small conn-commit conn-btn",
          onclick: () => openTracked((onClosed) => openShareModal(conn, {}, () => refresh({ notifyHome: true }), onClosed)),
        }, icon("plus", 14), "Share a note"),
      );
      if (canRenewConnection(conn)) {
        actions.push(
          h("button", {
            type: "button",
            class: "btn small conn-btn",
            onclick: () => openTracked((onClosed) => openRenewModal(conn, () => refresh(), onClosed)),
          }, "Renew / limit"),
        );
      }
      actions.push(
        h("button", {
          type: "button",
          class: "btn small conn-btn",
          onclick: (e: Event) => void runConfirmedAction(
            e.currentTarget as HTMLButtonElement,
            {
              title: `Pause ${title}?`,
              text: "Pausing blocks every tool right away, cancels pending proposals, and removes all shares for this account. "
                + "Expiry keeps running while paused. Resuming later will not restore any shares.",
              confirm: "Pause",
            },
            "Pausing…",
            () => runAction("pause", { id: conn.id }, `${title} paused`),
          ),
        }, icon("pause", 14), "Pause"),
      );
    } else if (state === "paused") {
      actions.push(
        h("button", {
          type: "button",
          class: "btn small conn-commit conn-btn",
          onclick: (e: Event) => void runConfirmedAction(
            e.currentTarget as HTMLButtonElement,
            {
              title: `Resume ${title}?`,
              text: "This account will be able to connect again, with no notes shared. Previously removed shares and cancelled proposals are not restored — share notes again explicitly.",
              confirm: "Resume",
            },
            "Resuming…",
            () => runAction("resume", { id: conn.id }, `${title} resumed — no notes shared yet`),
          ),
        }, icon("play", 14), "Resume"),
      );
    }

    if (state !== "revoked" && state !== "expired") {
      actions.push(
        h("button", {
          type: "button",
          class: "btn small quiet danger conn-btn",
          onclick: (e: Event) => void runConfirmedAction(
            e.currentTarget as HTMLButtonElement,
            {
              title: `Revoke ${title}?`,
              text: "Revoking disconnects this account, removes all shares, and cancels any pending proposals. Reconnecting needs a fresh one-time link code. "
                + "It cannot recall copies already read or undo a saved edit.",
              confirm: "Revoke",
              danger: true,
            },
            "Revoking…",
            () => runAction("revoke", { id: conn.id }, `${title} revoked`, conn.id),
          ),
        }, "Revoke"),
      );
    }

    const shareSection = state === "linked"
      ? h("div", { class: "conn-shares" },
          h("h4", { class: "conn-subhead" }, `Shared notes (${conn.shares.length})`),
          conn.shares.length
            ? h("div", { class: "conn-share-list" }, conn.shares.map((s) => renderShareRow(conn, s)))
            : h("p", { class: "conn-muted" }, "Nothing shared yet. Choose Share a note to preview and share a specific note or section."))
      : state === "paused"
        ? h("p", { class: "conn-muted" }, "All tools are blocked and shares have been removed while paused. Expiry continues. Resuming will not restore previous shares.")
        : state === "pending"
          ? h("p", { class: "conn-muted" }, "Waiting for the authorization screen to finish linking. No vault files are accessible.")
          : state === "expired"
            ? h("p", { class: "conn-muted" }, "Expired. OAuth access and shares have ended — create a new link to reconnect.")
            : h("p", { class: "conn-muted" }, "Disconnected. Create a new link to issue a new grant.");

    return h("article", { class: ["conn-card", `is-${state}`], dataset: { connectionId: conn.id } },
      h("div", { class: "conn-card-head" },
        h("div", { class: "conn-card-title" },
          h("span", { class: "conn-client-tag" }, clientLabel(conn.client)),
          h("h3", null, conn.label)),
        statusPill(connectionStateLabel(state), connectionTone(state))),
      h("p", { class: "conn-sub-meta" }, metaParts.join(" · ")),
      state === "linked" || state === "paused"
        ? h("div", { class: "conn-usage" },
            h("div", { class: "conn-usage-head" },
              h("span", { class: "conn-sub-meta" }, formatUsageLine(conn.used, conn.limit))),
            h("div", { class: "conn-usage-bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(conn.limit), "aria-valuenow": String(conn.used) },
              h("span", { class: "conn-usage-fill", style: { width: pct } })))
        : null,
      h("p", { class: "conn-caveat-note" }, clientScopeCaveat(conn.client)),
      shareSection,
      actions.length ? h("div", { class: "conn-card-actions" }, ...actions) : null);
  };

  const renderProposalRow = (p: ConnectionProposal, pending: boolean): HTMLElement => {
    const who = connectionTitle(p.client, p.label);
    const meta = pending
      ? `${who} · ${formatExpiry(p.expires_at)}`
      : `${who} · ${formatEpochAgo(p.created_at)}`;
    return h("div", { class: ["conn-proposal-row", pending && "is-pending"], dataset: { proposalId: p.id } },
      h("div", { class: "conn-proposal-info" },
        h("div", { class: "conn-proposal-top" },
          h("strong", null, p.summary),
          statusPill(proposalStateLabel(p.state, p.edited), proposalTone(p.state))),
        h("div", { class: "conn-share-sub" },
          h("span", null, meta),
          h("span", { class: "conn-dot-sep", "aria-hidden": "true" }, "·"),
          h("button", {
            type: "button",
            class: "conn-path-link",
            onclick: () => go({ view: "page", path: p.path }),
          }, p.path)),
        p.reason ? h("p", { class: "conn-muted conn-proposal-reason" }, p.reason) : null),
      h("div", { class: "conn-proposal-actions" },
        pending
          ? h("button", {
              type: "button",
              class: "btn small conn-commit conn-btn",
              onclick: () => openTracked((onClosed) => openConnectionReviewModal(p, {
                onChanged: () => refresh({ notifyHome: true }),
                onClosed,
              })),
            }, "Review")
          : null,
        !pending && p.state === "saved" && p.can_undo
          ? h("button", {
              type: "button",
              class: "btn small danger conn-btn",
              onclick: async (e: Event) => {
                if (actionBusy || disposed || !sectionActive) return;
                const btn = e.currentTarget as HTMLButtonElement;
                const epoch = sectionEpoch;
                actionBusy = true;
                try {
                  await runGuardedUndo(p, {
                    button: btn,
                    registerConfirm: registerModalCloser,
                    isAborted: () => disposed || !sectionActive || epoch !== sectionEpoch,
                    onChanged: () => refresh({ notifyHome: true }),
                    onUpdated: (_next, info) => {
                      if (info.conflict) toast(info.conflict, { error: true });
                      else if (info.ambiguous) toast(info.ambiguous, { error: true });
                    },
                  });
                } finally {
                  actionBusy = false;
                }
              },
            }, icon("undo", 14), "Undo")
          : null,
        !pending && p.state === "uncertain"
          ? h("button", {
              type: "button",
              class: "btn small conn-btn",
              onclick: () => openTracked((onClosed) => openConnectionReviewModal(p, {
                onChanged: () => refresh({ notifyHome: true }),
                onClosed,
              })),
            }, "Inspect")
          : null));
  };

  const renderActivityList = (entries: ConnectionActivity[], byId: Map<string, ConnectionRecord>): HTMLElement => {
    const tz = store.get().vault?.tz;
    const recent = entries.slice(0, 30);
    return h("details", { class: "conn-details", open: recent.length > 0 && recent.length <= 6 },
      h("summary", null,
        h("span", null, `Recent activity (${entries.length})`),
        icon("chevronDown", 16)),
      h("p", { class: "conn-muted conn-activity-note" },
        "Logs show assistant, action, outcome and time only. Note excerpts, search terms, prompts and codes are never logged."),
      recent.length
        ? h("ul", { class: "conn-activity-list" },
            ...recent.map((entry) => {
              const conn = byId.get(entry.connection_id);
              const who = conn ? connectionTitle(conn.client, conn.label) : "Outside assistant";
              const ok = /^(ok|success|allowed|saved)/i.test(entry.outcome);
              const bad = /^(denied|forbidden|blocked|rate_limited|limit|uncertain)/i.test(entry.outcome);
              return h("li", { class: "conn-activity-row" },
                h("div", { class: "conn-activity-main" },
                  h("strong", null, formatActivityAction(entry.action)),
                  h("span", { class: "conn-sub-meta" }, who)),
                h("div", { class: "conn-activity-right" },
                  statusPill(formatActivityOutcome(entry.outcome), bad ? "warn" : ok ? "ok" : "muted"),
                  h("span", { class: "conn-sub-meta conn-activity-time" }, formatActivityStamp(entry.at, Date.now(), tz))));
            }))
        : h("p", { class: "conn-muted" }, "No assistant activity recorded yet."));
  };

  const render = (): void => {
    if (disposed || !sectionActive) return;
    if (!data) {
      if (loadError) {
        replace(bodyHost,
          h("div", { class: "conn-callout is-danger", role: "alert" },
            h("strong", null, "Couldn’t load connections"),
            h("p", null, loadError)),
          h("button", {
            type: "button",
            class: "btn conn-btn",
            onclick: () => {
              loadError = "";
              replace(bodyHost, skeletonLines(["48%", "82%", "64%"], { compact: true, label: "Loading connections" }));
              void refresh();
            },
          }, "Try again"));
      }
      return;
    }

    const snap = data;
    const byId = new Map<string, ConnectionRecord>();
    for (const c of snap.connections) byId.set(c.id, c);

    const activeConnections = snap.connections.filter((c) => {
      const st = effectiveConnectionState(c);
      return st !== "revoked" && st !== "expired";
    });
    const endedConnections = snap.connections.filter((c) => {
      const st = effectiveConnectionState(c);
      return st === "revoked" || st === "expired";
    });
    const hasExpired = endedConnections.some((c) => effectiveConnectionState(c) === "expired");
    const hasRevoked = endedConnections.some((c) => effectiveConnectionState(c) === "revoked");
    const pendingProposals = snap.proposals.filter((p) => p.state === "pending");
    const pastProposals = snap.proposals.filter((p) => p.state !== "pending");
    const canLink = snap.endpoint !== null && window.isSecureContext;

    const toolbar = h("div", { class: "conn-toolbar" },
      h("button", {
        type: "button",
        class: ["btn conn-btn", !canLink && "conn-commit"],
        onclick: () => openTracked((onClosed) => openShareModal(null, {}, () => {}, onClosed)),
      }, icon("eye", 16), "Preview privately"),
      canLink
        ? h("button", {
            type: "button",
            class: "btn conn-commit conn-btn",
            onclick: () => openTracked((onClosed) => openLinkModal((created) => {
              showActiveLink(created);
              void refresh();
            }, onClosed)),
          }, icon("plus", 15), "Link assistant")
        : null,
      h("button", {
        type: "button",
        class: "btn quiet conn-btn conn-refresh",
        "aria-label": "Refresh",
        onclick: (e: Event) => void withButtonLoading(e.currentTarget as HTMLButtonElement, () => refresh(), "Refreshing…"),
      }, icon("refresh", 16), h("span", null, "Refresh")),
      activeConnections.length
        ? h("button", {
            type: "button",
            class: "btn quiet danger conn-btn",
            onclick: (e: Event) => void runConfirmedAction(
              e.currentTarget as HTMLButtonElement,
              {
                title: "Disconnect all of your connections here?",
                text: "This revokes only your active, paused and pending assistant connections in this vault right away, removes their shares, and cancels your pending proposals. "
                  + "Connections created by other vault owners are not affected. Reconnecting requires fresh one-time codes. Copies already read cannot be recalled, and saved edits stay in the vault.",
                confirm: "Disconnect my connections",
                danger: true,
              },
              "Disconnecting…",
              () => runAction("disconnect_all", {}, "Your connections in this vault were disconnected", "all"),
            ),
          }, "Disconnect all my connections")
        : null);

    const endpointNote = snap.endpoint === null
      ? h("div", { class: "conn-callout is-info", role: "status" },
          h("strong", { class: "conn-private-title" }, icon("lock", 18), "Outside access is off"),
          h("p", null, "Preview a note or section here without changing the original. Nothing is sent to Grok or Claude."))
      : !window.isSecureContext
        ? h("div", { class: "conn-callout is-warn" }, "Open Peers over HTTPS to manage credentials.")
        : null;

    const inlineError = loadError
      ? h("div", { class: "conn-callout is-warn", role: "alert" }, h("p", null, `Couldn’t refresh: ${loadError}`))
      : null;

    const pendingBlock = pendingProposals.length
      ? h("div", { class: "conn-section" },
          h("h3", { class: "conn-section-title" },
            "Waiting for your review",
            h("span", { class: "count" }, String(pendingProposals.length))),
          h("div", { class: "conn-proposal-list" },
            pendingProposals.map((p) => renderProposalRow(p, true))))
      : null;

    const connectionsBlock = activeConnections.length
      ? h("div", { class: "conn-section" },
          h("h3", { class: "conn-section-title" }, "Your authorized accounts"),
          h("div", { class: "conn-cards" }, activeConnections.map(renderConnectionCard)))
      : h("div", { class: "conn-empty-card" },
          h("strong", null, "No outside assistants connected"),
          h("p", null, canLink
            ? "Link Grok Bot or Claude to preview and share specific notes or sections. Every proposed change waits for your review in Peers."
            : "For stronger separation, connect a different vault that holds only the copies you choose."));

    const endedTitle = hasExpired && hasRevoked
      ? `Disconnected and expired accounts (${endedConnections.length})`
      : hasExpired
        ? `Expired accounts (${endedConnections.length})`
        : `Disconnected accounts (${endedConnections.length})`;

    const endedBlock = endedConnections.length
      ? h("details", { class: "conn-details", open: hasExpired },
          h("summary", null,
            h("span", null, endedTitle),
            icon("chevronDown", 16)),
          h("div", { class: "conn-cards" }, endedConnections.map(renderConnectionCard)))
      : null;

    const pastBlock = pastProposals.length
      ? h("details", { class: "conn-details", open: pastProposals.some((p) => (p.state === "saved" && p.can_undo) || p.state === "uncertain") },
          h("summary", null,
            h("span", null, `Recent proposals (${pastProposals.length})`),
            icon("chevronDown", 16)),
          h("div", { class: "conn-proposal-list" },
            pastProposals.slice(0, 20).map((p) => renderProposalRow(p, false))))
      : null;

    replace(bodyHost,
      snap.endpoint !== null ? h("p", { class: "muted conn-intro" },
        "Connecting an account shares no notes. Choose what it can read and review each proposed edit before it takes effect.") : null,
      endpointNote,
      toolbar,
      inlineError,
      pendingBlock,
      activeConnections.length || canLink ? connectionsBlock : null,
      endedBlock,
      pastBlock,
      snap.activity.length || canLink ? renderActivityList(snap.activity, byId) : null);
  };

  const clearSectionContents = (): void => {
    sectionActive = false;
    loadSeq++;
    sectionEpoch++;
    clearActiveLink();
    closeAllModals();
    data = null;
    loadError = "";
    clearInputsIn(bodyHost);
    replace(bodyHost);
    opts.onHint?.(connectionsSectionHint(null));
  };

  const onEnterSection = (): void => {
    if (disposed || !canUseConnections(store.get())) return;
    if (sectionActive) {
      checkActiveLinkExpiry();
      return;
    }
    sectionActive = true;
    sectionEpoch++;
    if (!data && !loadError) {
      replace(bodyHost, skeletonLines(["48%", "82%", "64%"], { compact: true, label: "Loading connections" }));
    }
    void refresh();
  };

  const onLeaveSection = (): void => {
    clearSectionContents();
  };

  const stopOwnerWatch = watchOwnerAccess(clearSectionContents);
  document.addEventListener("visibilitychange", checkActiveLinkExpiry);
  window.addEventListener("focus", checkActiveLinkExpiry);
  window.addEventListener("pageshow", checkActiveLinkExpiry);

  const host = h("section", { class: "card rooms-connections-pane", id: "settings-connections" },
    h("h2", { class: "sec" }, "Connections"),
    linkCodeHost,
    bodyHost);

  return {
    el: host,
    onEnterSection,
    onLeaveSection,
    dispose: () => {
      disposed = true;
      clearSectionContents();
      document.removeEventListener("visibilitychange", checkActiveLinkExpiry);
      window.removeEventListener("focus", checkActiveLinkExpiry);
      window.removeEventListener("pageshow", checkActiveLinkExpiry);
      stopOwnerWatch();
    },
  };
}

// ------------------------------------------------------------------ Home pending review cards

/**
 * Owner-only Home pending cards for `today.connection_reviews` (ordinary Rooms + Duo Book).
 * Suppressed completely for non-owners or servers without `vault.connections === true`.
 */
export function homeConnectionReviews(
  today: unknown,
  opts: { onChanged?: () => void; onOpenSettings?: () => void } = {},
): HTMLElement | null {
  const pending = pendingConnectionReviews(today, store.get());
  if (!pending.length) return null;

  const openManage = (): void => {
    if (opts.onOpenSettings) opts.onOpenSettings();
    else openSettingsSection("connections");
  };

  return h("section", {
    class: "room-group conn-home-group",
    dataset: { connHomeReviews: "1" },
    "aria-label": "Assistant proposals",
  },
    h("div", { class: "room-group-head" },
      h("h2", null,
        "Assistant proposals",
        h("span", { class: "conn-home-count" }, String(pending.length))),
      h("button", {
        type: "button",
        class: "room-link",
        dataset: { focus: "home:conn:manage" },
        onclick: openManage,
      }, "Manage", icon("chevronRight", 16))),
    h("div", { class: "room-list conn-home-list" },
      pending.map((proposal) => {
        const who = connectionTitle(proposal.client, proposal.label);
        const expiry = formatExpiry(proposal.expires_at);
        const meta = expiry ? `${who} · ${proposal.path} · ${expiry}` : `${who} · ${proposal.path}`;
        return h("button", {
          type: "button",
          class: "room-row conn-home-row",
          dataset: { focus: `home:conn:${proposal.id}`, proposalId: proposal.id },
          onclick: () => openConnectionReviewModal(proposal, {
            onChanged: () => {
              if (opts.onChanged) opts.onChanged();
              else void loadToday(true).catch(fail);
            },
            onOpenSettings: openManage,
          }),
        },
          h("span", { class: "conn-home-mark", "aria-hidden": "true" }, icon("link", 19)),
          h("span", { class: "room-description" },
            h("small", null, meta),
            h("strong", null, proposal.summary),
            proposal.reason ? h("small", { class: "conn-home-reason" }, proposal.reason) : null),
          h("span", { class: "room-pill" }, "Review"));
      })));
}
