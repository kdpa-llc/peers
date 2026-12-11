/**
 * Native OpenUI Lang -> DOM renderer built strictly with `h()` (ADR 0041, CONTRACT_TESTS #3).
 *
 * Powers both live-streaming chat replies and rendered Markdown/Org pages with zero HTML
 * parsing, zero external dependencies, and full day/night + responsive theme parity.
 */
import {
  asList, asNum, asText, isOpenUiAction, isOpenUiElement, isOpenUiPending, isOpenUiRecord,
  normalizeTone, parseOpenUi, safeExternalUrl, type OpenUiAction, type OpenUiElement, type OpenUiValue,
} from "../../src/vault/openui.ts";
import { h, replace } from "./dom.ts";
import { icon } from "./icons.ts";

export type OpenUiRenderHooks = {
  /** Open a vault page (and optional heading) inside Peers. */
  openPage(path: string, heading?: string): void;
  /** Resolve a relative vault path against the current document/conversation folder. */
  resolveVault?(href: string): string;
  /** Send a user-triggered action/form reply back to the owning agent. */
  onAssistantAction?(text: string): void | Promise<void>;
  /** True while the containing assistant reply is actively streaming tokens. */
  streaming?: boolean;
};

type FormBinding = {
  name: string;
  label: string;
  read: () => string;
  required: boolean;
  focus: () => void;
};

type RenderCtx = OpenUiRenderHooks & {
  formBindings?: FormBinding[];
  submitForm?: (prefix?: string) => void;
};

/** Render an OpenUI Lang block into a self-contained widget with a Source/View toggle. */
export function renderOpenUiBlock(source: string, hooks: OpenUiRenderHooks): HTMLElement {
  const streaming = Boolean(hooks.streaming);
  const doc = parseOpenUi(source, { streaming });

  if (!doc.root) {
    if (streaming) {
      return h("div", { class: "oui-root oui-loading", role: "status", "aria-label": "Building view" },
        h("span", { class: "spinner", "aria-hidden": "true" }),
        h("span", { class: "shimmer-text" }, "Building interactive view…"));
    }
    return h("div", { class: "md-code" },
      h("div", { class: "md-code-lang" }, "openui"),
      h("pre", null, h("code", null, source)));
  }

  let showingSource = false;
  const stage = h("div", { class: "oui-stage" });
  const rendered = renderNode(doc.root, { ...hooks });
  stage.append(rendered);

  const toggleBtn = streaming
    ? null
    : h("button", {
        type: "button",
        class: "oui-src-toggle",
        title: "Toggle OpenUI source",
        "aria-pressed": "false",
        onclick: () => {
          showingSource = !showingSource;
          toggleBtn!.setAttribute("aria-pressed", showingSource ? "true" : "false");
          toggleBtn!.textContent = showingSource ? "View" : "Source";
          if (showingSource) {
            replace(stage, h("pre", { class: "oui-source-pre" }, h("code", null, source)));
          } else {
            replace(stage, renderNode(doc.root!, { ...hooks }));
          }
        },
      }, "Source") as HTMLButtonElement;

  const footer = doc.incomplete && streaming
    ? h("div", { class: "oui-stream-foot", role: "status" },
        h("span", { class: "spinner", "aria-hidden": "true" }),
        h("span", { class: "shimmer-text" }, "Updating…"))
    : null;

  return h("div", { class: ["oui-root", streaming && "is-streaming"] },
    toggleBtn ? h("div", { class: "oui-toolbar" }, toggleBtn) : null,
    stage,
    footer);
}

function renderNode(val: OpenUiValue, ctx: RenderCtx): Node {
  if (val === null || val === undefined) return document.createTextNode("");
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return h("p", { class: "oui-text" }, String(val));
  }
  if (Array.isArray(val)) {
    const frag = document.createDocumentFragment();
    for (const item of val) frag.append(renderNode(item, ctx));
    return frag;
  }
  if (isOpenUiPending(val)) {
    return h("div", { class: "oui-placeholder", role: "status", "aria-label": `Loading ${val.name}` },
      h("div", { class: "oui-placeholder-bar" }));
  }
  if (!isOpenUiElement(val)) return document.createTextNode("");

  const kind = val.type.toLowerCase();
  const a = val.args;

  switch (kind) {
    case "space":
      return renderSpaceRoot(val, ctx);
    case "status":
      return renderBadge(asText(a[0]), "accent");
    case "header":
    case "spaceheader": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const title = cfg ? asText(cfg.title) : asText(a[0]);
      const sub = cfg ? asText(cfg.lead ?? cfg.subtitle) : asText(a[1]);
      const eyebrow = cfg ? asText(cfg.eyebrow) : asText(a[2]);
      return h("div", { class: "oui-header" },
        eyebrow ? h("div", { class: "oui-eyebrow" }, eyebrow) : null,
        title ? h("h3", { class: "oui-title" }, title) : null,
        sub ? h("p", { class: "oui-lead" }, sub) : null);
    }
    case "stack":
    case "column": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : isOpenUiRecord(a[1]) ? a[1] : null;
      const kids = cfg && a[0] === cfg ? asList(cfg.children) : asList(a[0]);
      const dir = (cfg ? asText(cfg.direction) : (typeof a[1] === "string" ? a[1] : "column")).toLowerCase();
      return h("div", { class: ["oui-stack", dir === "row" && "is-row"] }, kids.map((k) => renderNode(k, ctx)));
    }
    case "row": {
      const kids = isOpenUiRecord(a[0]) ? asList(a[0].children) : asList(a[0]);
      return h("div", { class: "oui-stack is-row" }, kids.map((k) => renderNode(k, ctx)));
    }
    case "grid": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : isOpenUiRecord(a[1]) ? a[1] : null;
      const kids = cfg && a[0] === cfg ? asList(cfg.children) : asList(a[0]);
      const cols = asNum(cfg ? cfg.cols ?? cfg.columns : a[1]);
      return h("div", {
        class: ["oui-grid", cols === 3 && "cols-3", cols === 4 && "cols-4"],
      }, kids.map((k) => h("div", { class: "oui-grid-cell" }, renderNode(k, ctx))));
    }
    case "card":
      return renderCard(val, ctx);
    case "cardheader": {
      const title = isOpenUiRecord(a[0]) ? asText(a[0].title) : asText(a[0]);
      const sub = isOpenUiRecord(a[0]) ? asText(a[0].subtitle) : asText(a[1]);
      return h("div", { class: "oui-card-head" },
        h("h3", { class: "oui-card-title" }, title),
        sub ? h("p", { class: "oui-card-sub" }, sub) : null);
    }
    case "textcontent":
    case "text": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const text = cfg ? asText(cfg.text ?? cfg.value) : asText(a[0]);
      const variant = (cfg ? asText(cfg.variant) : asText(a[1])).toLowerCase();
      if (variant === "title" || variant === "large-heavy") return h("h3", { class: "oui-text-title" }, text);
      if (variant === "heading" || variant === "subheading") return h("h4", { class: "oui-text-heading" }, text);
      if (variant === "code") return h("pre", { class: "oui-text-code" }, h("code", null, text));
      return h("p", { class: ["oui-text", (variant === "muted" || variant === "small") && "is-muted", variant === "lead" && "is-lead"] }, text);
    }
    case "badge":
    case "tag": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      return renderBadge(cfg ? asText(cfg.label ?? cfg.text) : asText(a[0]), cfg ? asText(cfg.tone) : asText(a[1]));
    }
    case "callout": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const firstRaw = !cfg ? asText(a[0]).trim().toLowerCase() : "";
      const toneFirst = !cfg && a.length >= 3 && /^(info|accent|warn|warning|danger|error|good|success|neutral)$/.test(firstRaw);
      const title = cfg ? asText(cfg.title) : asText(toneFirst ? a[1] : a[0]);
      const body = cfg ? asText(cfg.body ?? cfg.text) : asText(toneFirst ? a[2] : a[1]);
      const rawTone = cfg ? asText(cfg.tone ?? cfg.variant) : asText(toneFirst ? a[0] : a[2]);
      const tone = rawTone.trim().toLowerCase() === "info" ? "accent" : normalizeTone(rawTone);
      const ic = tone === "warn" || tone === "danger" ? "alert" : tone === "good" ? "check" : "sparkle";
      return h("div", { class: ["oui-callout", `is-${tone}`] },
        title ? h("div", { class: "oui-callout-title" }, icon(ic, 14), h("span", null, title)) : null,
        body ? h("div", { class: "oui-callout-body" }, body) : null);
    }
    case "divider":
      return h("hr", { class: "oui-divider" });
    case "stats":
    case "statsrow": {
      const items = isOpenUiRecord(a[0]) ? asList(a[0].items ?? a[0].children) : asList(a[0]);
      return h("div", { class: "oui-stats" }, items.map((it) => renderNode(it, ctx)));
    }
    case "stat":
    case "metric": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const label = cfg ? asText(cfg.label) : asText(a[0]);
      const value = cfg ? asText(cfg.value) : asText(a[1]);
      const delta = cfg ? asText(cfg.delta ?? cfg.note) : asText(a[2]);
      const tone = normalizeTone(cfg ? asText(cfg.tone) : asText(a[3]));
      return h("div", { class: "oui-stat" },
        h("div", { class: "oui-stat-k" }, label),
        h("div", { class: "oui-stat-v" }, value),
        delta ? h("div", { class: ["oui-stat-d", `is-${tone}`] }, delta) : null);
    }
    case "table":
      return renderTable(val, ctx);
    case "list": {
      const items = isOpenUiRecord(a[0]) ? asList(a[0].items ?? a[0].children) : asList(a[0]);
      return h("div", { class: "oui-list" }, items.map((it) => renderNode(it, ctx)));
    }
    case "listitem": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const title = cfg ? asText(cfg.title ?? cfg.text) : asText(a[0]);
      const sub = cfg ? asText(cfg.subtitle ?? cfg.detail) : asText(a[1]);
      const meta = cfg ? asText(cfg.meta ?? cfg.when ?? cfg.amount) : asText(a[2]);
      const rawSt = cfg ? (cfg.status ?? cfg.done) : a[3];
      const status = typeof rawSt === "boolean" ? (rawSt ? "done" : "due") : asText(rawSt).toLowerCase();
      const mark = status === "done" || status === "ok" || status === "true"
        ? h("span", { class: "oui-li-mark is-done", "aria-label": "done" }, icon("check", 12))
        : status === "due" || status === "open" || status === "false"
          ? h("span", { class: "oui-li-mark is-due", "aria-hidden": "true" })
          : null;
      return h("div", { class: "oui-li" },
        mark,
        h("div", { class: "oui-li-body" },
          h("div", { class: "oui-li-title" }, title),
          sub ? h("div", { class: "oui-li-sub" }, sub) : null),
        meta ? h("span", { class: "oui-li-meta" }, meta) : null);
    }
    case "keyvalue":
    case "keyvaluelist":
      return renderKeyValue(val);
    case "timeline":
      return renderTimeline(val);
    case "milestone":
      return renderMilestone(val);
    case "barchart":
    case "verticalbars":
      return renderBarChart(val);
    case "horizontalbars":
      return renderHorizontalBars(val);
    case "progress": {
      const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
      const valNum = asNum(cfg ? cfg.value : a[0]) ?? 0;
      const label = cfg ? asText(cfg.label) : asText(a[1]);
      const maxNum = asNum(cfg ? cfg.max : a[2]) ?? 100;
      const pct = Math.max(0, Math.min(100, Math.round((valNum / Math.max(1, maxNum)) * 100)));
      return h("div", { class: "oui-progress" },
        label ? h("div", { class: "oui-progress-head" }, h("span", null, label), h("span", null, `${pct}%`)) : null,
        h("div", { class: "oui-meter", role: "progressbar", "aria-valuenow": String(pct), "aria-valuemin": "0", "aria-valuemax": "100" },
          h("div", { class: "oui-meter-fill", style: { width: `${pct}%` } })));
    }
    case "tabs":
      return renderTabs(val, ctx);
    case "buttons": {
      const kids = isOpenUiRecord(a[0]) ? asList(a[0].children) : asList(a[0]);
      const layout = (typeof a[1] === "string" ? a[1] : isOpenUiRecord(a[0]) ? asText(a[0].layout) : "row").toLowerCase();
      return h("div", { class: ["oui-buttons", layout === "column" && "is-col"] }, kids.map((k) => renderNode(k, ctx)));
    }
    case "button":
      return renderButton(val, ctx);
    case "form":
      return renderForm(val, ctx);
    case "formcontrol":
      return renderFormControl(val, ctx);
    case "input":
      return renderInput(val, ctx);
    case "textarea":
      return renderTextArea(val, ctx);
    case "select":
      return renderSelect(val, ctx);
    case "checkbox":
      return renderCheckbox(val, ctx);
    default: {
      // Graceful fallback for unknown components: render any nested child elements or text.
      const kids = a.flatMap((arg) => (Array.isArray(arg) ? arg : [arg]))
        .filter((x) => isOpenUiElement(x) || isOpenUiPending(x) || typeof x === "string");
      if (!kids.length) return document.createTextNode("");
      return h("div", { class: "oui-stack" }, kids.map((k) => renderNode(k, ctx)));
    }
  }
}

function renderSpaceRoot(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  let title = "";
  let status = "";
  let lead = "";
  let eyebrow = "";
  let children: OpenUiValue[] = [];
  if (isOpenUiRecord(a[0])) {
    title = asText(a[0].title);
    status = asText(a[0].status);
    lead = asText(a[0].lead ?? a[0].subtitle);
    eyebrow = asText(a[0].eyebrow);
    children = asList(a[0].children ?? a[1]);
  } else {
    title = asText(a[0]);
    status = asText(a[1]);
    children = asList(a[2]);
    if (isOpenUiRecord(a[3])) {
      eyebrow = asText(a[3].eyebrow);
      lead = asText(a[3].lead ?? a[3].subtitle);
    }
  }
  return h("div", { class: "oui-stack" },
    title || status || lead || eyebrow
      ? h("div", { class: "oui-header" },
          eyebrow ? h("div", { class: "oui-eyebrow" }, eyebrow) : null,
          title ? h("h3", { class: "oui-title" }, title) : null,
          status ? h("div", { class: "oui-space-status" }, renderBadge(status, "accent")) : null,
          lead ? h("p", { class: "oui-lead" }, lead) : null)
      : null,
    children.map((c) => renderNode(c, ctx)));
}

function renderBadge(label: string, rawTone: string): HTMLElement {
  const tone = normalizeTone(rawTone);
  return h("span", { class: ["oui-badge", `is-${tone}`] }, label);
}

function renderCard(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  let title = "";
  let sub = "";
  let from: string[] = [];
  let urgent = false;
  let kids: OpenUiValue[] = [];

  const parseFrom = (v: OpenUiValue | undefined): string[] => {
    if (typeof v === "string") return v.split(";").map((s) => s.trim()).filter(Boolean);
    if (Array.isArray(v)) return v.map((x) => asText(x).trim()).filter(Boolean);
    return [];
  };

  if (isOpenUiRecord(a[0])) {
    title = asText(a[0].title);
    sub = asText(a[0].subtitle);
    from = parseFrom(a[0].from);
    urgent = Boolean(a[0].urgent);
    kids = asList(a[0].children ?? a[1]);
  } else if (typeof a[0] === "string") {
    title = a[0];
    kids = asList(a[1]);
    if (isOpenUiRecord(a[2])) {
      sub = asText(a[2].subtitle);
      from = parseFrom(a[2].from);
      urgent = Boolean(a[2].urgent);
    } else if (typeof a[2] === "string") {
      from = parseFrom(a[2]);
    }
  } else {
    kids = asList(a[0]);
    if (isOpenUiRecord(a[1])) {
      title = asText(a[1].title);
      sub = asText(a[1].subtitle);
      from = parseFrom(a[1].from);
      urgent = Boolean(a[1].urgent);
    }
  }

  const fromBtn = from.length
    ? h("button", {
        type: "button",
        class: "oui-from-btn",
        title: from.join(", "),
        onclick: () => {
          const first = from[0]!;
          const [rawPath, heading] = first.split("#");
          const resolved = ctx.resolveVault ? ctx.resolveVault(rawPath!.trim()) : rawPath!.trim();
          ctx.openPage(resolved, heading?.trim() || undefined);
        },
      }, `from ${from[0]!.split("/").pop()?.replace(/\.(md|markdown|org)$/i, "") ?? from[0]}`)
    : null;

  return h("section", { class: ["oui-card", urgent && "is-urgent"] },
    title || fromBtn
      ? h("div", { class: "oui-card-top" },
          title ? h("h4", { class: "oui-card-title" }, title) : null,
          fromBtn)
      : null,
    sub ? h("p", { class: "oui-card-sub" }, sub) : null,
    h("div", { class: "oui-card-body" }, kids.map((k) => renderNode(k, ctx))));
}

function renderTable(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
  const columns = (cfg ? asList(cfg.columns) : asList(a[0])).map((c) => asText(c));
  const rawRows = (cfg ? asList(cfg.rows) : asList(a[1])).map((r) => asList(r));

  let sortCol = -1;
  let sortAsc = true;
  let filterText = "";

  const tbody = h("tbody");
  const theadRow = h("tr");
  const headerButtons: HTMLButtonElement[] = [];

  const cellText = (v: OpenUiValue | undefined): string => {
    if (isOpenUiElement(v)) return asText(v.args[0]);
    return asText(v);
  };

  const redrawRows = (): void => {
    const q = filterText.trim().toLowerCase();
    let rows = q
      ? rawRows.filter((row) => row.some((cell) => cellText(cell).toLowerCase().includes(q)))
      : [...rawRows];
    if (sortCol >= 0) {
      rows.sort((ra, rb) => {
        const va = cellText(ra[sortCol]);
        const vb = cellText(rb[sortCol]);
        const na = Number(va.replace(/[$,% ,]/g, ""));
        const nb = Number(vb.replace(/[$,% ,]/g, ""));
        const cmp = Number.isFinite(na) && Number.isFinite(nb) && va !== "" && vb !== ""
          ? na - nb
          : va.localeCompare(vb, undefined, { numeric: true, sensitivity: "base" });
        return sortAsc ? cmp : -cmp;
      });
    }
    replace(tbody, rows.map((row) =>
      h("tr", null, row.map((cell) =>
        h("td", null, isOpenUiElement(cell) ? renderNode(cell, ctx) : cellText(cell))))));
    headerButtons.forEach((btn, idx) => {
      btn.setAttribute("aria-sort", sortCol === idx ? (sortAsc ? "ascending" : "descending") : "none");
      btn.classList.toggle("is-sorted", sortCol === idx);
    });
  };

  columns.forEach((col, idx) => {
    const btn = h("button", {
      type: "button",
      class: "oui-th-btn",
      onclick: () => {
        if (sortCol === idx) sortAsc = !sortAsc;
        else { sortCol = idx; sortAsc = true; }
        redrawRows();
      },
    }, col) as HTMLButtonElement;
    headerButtons.push(btn);
    theadRow.append(h("th", null, btn));
  });

  redrawRows();

  const searchBar = rawRows.length >= 6
    ? h("div", { class: "oui-table-search" },
        icon("search", 14),
        h("input", {
          type: "search",
          placeholder: "Filter rows…",
          "aria-label": "Filter table rows",
          oninput: (e: Event) => {
            filterText = (e.target as HTMLInputElement).value;
            redrawRows();
          },
        }))
    : null;

  return h("div", { class: "oui-table-box" },
    searchBar,
    h("div", { class: "oui-table-wrap" },
      h("table", { class: "oui-table" },
        columns.length ? h("thead", null, theadRow) : null,
        tbody)));
}

function renderKeyValue(el: OpenUiElement): HTMLElement {
  const a = el.args;
  const pairs: [string, string][] = isOpenUiRecord(a[0]) && !("items" in a[0])
    ? Object.entries(a[0]).map(([k, v]) => [k, asText(v)])
    : asList(isOpenUiRecord(a[0]) ? a[0].items : a[0]).map((it): [string, string] => {
        if (Array.isArray(it)) return [asText(it[0]), asText(it[1])];
        if (isOpenUiRecord(it)) return [asText(it.key ?? it.label), asText(it.value)];
        return [asText(it), ""];
      });
  return h("dl", { class: "oui-kv" }, pairs.map(([k, v]) =>
    h("div", { class: "oui-kv-row" }, h("dt", null, k), h("dd", null, v))));
}

function renderTimeline(el: OpenUiElement): HTMLElement {
  const a = el.args;
  const items = isOpenUiRecord(a[0]) ? asList(a[0].items) : asList(a[0]);
  const pct = Math.max(0, Math.min(100, asNum(isOpenUiRecord(a[0]) ? a[0].progress : a[1]) ?? 0));
  return h("div", { class: "oui-timeline" },
    h("div", { class: "oui-timeline-track", "aria-hidden": "true" },
      h("div", { class: "oui-timeline-fill", style: { width: `${pct}%` } })),
    h("div", { class: "oui-timeline-items" }, items.map((it) => renderMilestone(it))));
}

function renderMilestone(val: OpenUiValue): HTMLElement {
  const el = isOpenUiElement(val) ? val : null;
  const cfg = el ? (isOpenUiRecord(el.args[0]) ? el.args[0] : null) : (isOpenUiRecord(val) ? val : null);
  const title = cfg ? asText(cfg.title ?? cfg.label) : el ? asText(el.args[0]) : asText(val);
  const when = cfg ? asText(cfg.date ?? cfg.when) : el ? asText(el.args[1]) : "";
  const detail = cfg ? asText(cfg.detail ?? cfg.note) : el && el.args.length >= 4 ? asText(el.args[2]) : "";
  const status = (cfg ? asText(cfg.status) : el ? asText(el.args.length >= 4 ? el.args[3] : el.args[2]) : "").toLowerCase();
  const tone = status === "done" ? "is-done" : status === "now" || status === "current" ? "is-now" : "";
  return h("div", { class: ["oui-ms", tone || undefined] },
    h("span", { class: "oui-ms-pt", "aria-hidden": "true" }, status === "done" ? icon("check", 11) : null),
    when ? h("span", { class: "oui-ms-when" }, when) : null,
    h("span", { class: "oui-ms-title" }, title),
    detail ? h("span", { class: "oui-ms-sub" }, detail) : null);
}

function renderBarChart(el: OpenUiElement): HTMLElement {
  const a = el.args;
  const items = (isOpenUiRecord(a[0]) ? asList(a[0].items) : asList(a[0])).map((it) => {
    if (isOpenUiRecord(it)) return { label: asText(it.label), value: asNum(it.value) ?? 0, display: asText(it.display) };
    if (Array.isArray(it)) return { label: asText(it[0]), value: asNum(it[1]) ?? 0, display: asText(it[2]) };
    return { label: asText(it), value: 0, display: "" };
  });
  const maxVal = Math.max(1, ...items.map((x) => Math.abs(x.value)));
  return h("div", { class: "oui-vbars" }, items.map((x) => {
    const px = Math.max(4, Math.round((Math.abs(x.value) / maxVal) * 84));
    return h("div", { class: "oui-vbar" },
      h("span", { class: "oui-vbar-val" }, x.display || String(x.value)),
      h("div", { class: "oui-vbar-col", style: { height: `${px}px` } }),
      h("span", { class: "oui-vbar-lbl" }, x.label));
  }));
}

function renderHorizontalBars(el: OpenUiElement): HTMLElement {
  const a = el.args;
  const items = (isOpenUiRecord(a[0]) ? asList(a[0].items) : asList(a[0])).map((it) => {
    if (isOpenUiRecord(it)) {
      return {
        label: asText(it.label),
        value: asNum(it.value) ?? 0,
        max: asNum(it.max),
        target: asNum(it.target),
        display: asText(it.display),
        over: Boolean(it.over),
      };
    }
    if (Array.isArray(it)) return { label: asText(it[0]), value: asNum(it[1]) ?? 0, max: asNum(it[2]), target: undefined, display: asText(it[3]), over: false };
    return { label: asText(it), value: 0, max: undefined, target: undefined, display: "", over: false };
  });
  const maxVal = Math.max(1, ...items.map((x) => x.max ?? x.value));
  return h("div", { class: "oui-hbars" }, items.map((x) => {
    const denom = Math.max(1, x.max ?? maxVal);
    const w = Math.max(0, Math.min(100, Math.round((x.value / denom) * 100)));
    const targetPct = x.target !== undefined ? Math.max(0, Math.min(100, Math.round((x.target / denom) * 100))) : undefined;
    return h("div", { class: ["oui-hbar", x.over && "is-over"] },
      h("span", { class: "oui-hbar-lbl" }, x.label),
      h("div", { class: "oui-hbar-track" },
        h("div", { class: "oui-hbar-fill", style: { width: `${w}%` } }),
        targetPct !== undefined ? h("div", { class: "oui-hbar-mark", style: { left: `${targetPct}%` } }) : null),
      h("span", { class: "oui-hbar-val" }, x.display || String(x.value)));
  }));
}

function renderTabs(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  const tabs = (isOpenUiRecord(a[0]) ? asList(a[0].items) : asList(a[0])).map((it, idx) => {
    if (isOpenUiElement(it) && it.type.toLowerCase() === "tab") {
      return { label: asText(it.args[0]) || `Tab ${idx + 1}`, content: asList(it.args[1]) };
    }
    if (isOpenUiRecord(it)) {
      return { label: asText(it.label ?? it.title) || `Tab ${idx + 1}`, content: asList(it.children ?? it.content) };
    }
    return { label: `Tab ${idx + 1}`, content: [it] };
  });
  if (!tabs.length) return h("div", { class: "oui-tabs" });

  let active = 0;
  const tabBtns: HTMLButtonElement[] = [];
  const panelEls: HTMLElement[] = [];

  const select = (idx: number): void => {
    active = idx;
    tabBtns.forEach((b, i) => {
      b.classList.toggle("is-active", i === active);
      b.setAttribute("aria-selected", i === active ? "true" : "false");
    });
    panelEls.forEach((p, i) => p.classList.toggle("hidden", i !== active));
  };

  const tabList = h("div", { class: "oui-tab-list", role: "tablist" }, tabs.map((t, idx) => {
    const btn = h("button", {
      type: "button",
      class: ["oui-tab", idx === 0 && "is-active"],
      role: "tab",
      "aria-selected": idx === 0 ? "true" : "false",
      onclick: () => select(idx),
      onkeydown: (e: KeyboardEvent) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const next = (idx + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
        select(next);
        tabBtns[next]?.focus();
      },
    }, t.label) as HTMLButtonElement;
    tabBtns.push(btn);
    return btn;
  }));

  const panels = tabs.map((t, idx) => {
    const p = h("div", { class: ["oui-tab-panel", idx !== 0 && "hidden"], role: "tabpanel" },
      t.content.map((c) => renderNode(c, ctx)));
    panelEls.push(p);
    return p;
  });

  return h("div", { class: "oui-tabs" }, tabList, ...panels);
}

function runAction(action: OpenUiAction | undefined, fallbackLabel: string, ctx: RenderCtx, btn?: HTMLButtonElement): void {
  if (!action) {
    if (ctx.submitForm) { ctx.submitForm(fallbackLabel); return; }
    void ctx.onAssistantAction?.(fallbackLabel);
    return;
  }
  const name = action.name.toLowerCase();
  if (name === "toassistant" || name === "ask") {
    const msg = asText(action.args[0]) || fallbackLabel;
    if (ctx.submitForm && ctx.formBindings?.length && !action.args[0]) {
      ctx.submitForm(msg);
      return;
    }
    if (ctx.submitForm && ctx.formBindings?.length && btn?.type === "submit") {
      ctx.submitForm(msg);
      return;
    }
    if (ctx.submitForm && ctx.formBindings?.length) {
      ctx.submitForm(msg);
      return;
    }
    void ctx.onAssistantAction?.(msg);
    return;
  }
  if (name === "submitform") {
    const prefix = asText(action.args[0]) || fallbackLabel;
    if (ctx.submitForm) ctx.submitForm(prefix);
    else void ctx.onAssistantAction?.(prefix);
    return;
  }
  if (name === "openpage") {
    const raw = asText(action.args[0]).trim();
    if (!raw) return;
    const [p, hdg] = raw.split("#");
    const heading = asText(action.args[1]).trim() || hdg?.trim() || undefined;
    const resolved = ctx.resolveVault ? ctx.resolveVault(p!.trim()) : p!.trim();
    ctx.openPage(resolved, heading);
    return;
  }
  if (name === "openurl") {
    const href = safeExternalUrl(asText(action.args[0]));
    if (href) window.open(href, "_blank", "noopener,noreferrer");
  }
}

function renderButton(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
  const label = cfg ? asText(cfg.label ?? cfg.text) : asText(a[0]);
  const actionVal = cfg ? cfg.action : a[1];
  const action = isOpenUiAction(actionVal) ? actionVal : undefined;
  const variant = (cfg ? asText(cfg.variant) : asText(a[2])).toLowerCase();
  const isPrimary = variant === "primary";
  const isDanger = variant === "danger";
  const isQuiet = variant === "quiet" || variant === "ghost";

  if (action && action.name.toLowerCase() === "openurl") {
    const href = safeExternalUrl(asText(action.args[0]));
    if (href) {
      return h("a", {
        class: ["btn small", isPrimary && "primary", isDanger && "danger", isQuiet && "quiet"],
        href, target: "_blank", rel: "noopener noreferrer",
      }, label, icon("external", 12));
    }
  }

  const btn = h("button", {
    type: "button",
    class: ["btn small", isPrimary && "primary", isDanger && "danger", isQuiet && "quiet"],
    dataset: { tap: "extended" },
    onclick: () => runAction(action, label, ctx, btn),
  }, label) as HTMLButtonElement;
  return btn;
}

function renderForm(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  let formId = "form";
  let fieldsVal: OpenUiValue[] = [];
  let actionsVal: OpenUiValue[] = [];

  if (isOpenUiRecord(a[0])) {
    formId = asText(a[0].id ?? a[0].name) || "form";
    fieldsVal = asList(a[0].fields ?? a[0].children);
    actionsVal = asList(a[0].actions);
  } else if (Array.isArray(a[0])) {
    fieldsVal = a[0];
    actionsVal = a[1] ? asList(a[1]) : [];
  } else {
    formId = asText(a[0]) || "form";
    // OpenUI Lang convention: Form(name, actions, fields) OR Form(name, fields, actions)
    const arg1 = a[1];
    const arg2 = a[2];
    if (isOpenUiElement(arg1) && arg1.type.toLowerCase() === "buttons") {
      actionsVal = [arg1];
      fieldsVal = asList(arg2);
    } else if (Array.isArray(arg2)) {
      fieldsVal = asList(arg1);
      actionsVal = asList(arg2);
    } else {
      fieldsVal = asList(arg1);
      actionsVal = arg2 ? [arg2] : [];
    }
  }

  const hasInlineButton = fieldsVal.some((f) => isOpenUiElement(f) && (f.type.toLowerCase() === "buttons" || f.type.toLowerCase() === "button"));

  const bindings: FormBinding[] = [];
  const errLine = h("div", { class: "oui-form-err hidden", role: "alert" });
  const submitForm = (prefix?: string): void => {
    for (const b of bindings) {
      if (b.required && !b.read().trim()) {
        errLine.textContent = `Please fill in ${b.label || b.name}.`;
        errLine.classList.remove("hidden");
        b.focus();
        return;
      }
    }
    errLine.classList.add("hidden");
    const lines = bindings.map((b) => `- ${b.label || b.name}: ${b.read().trim() || "(empty)"}`);
    const header = prefix ? `${prefix}\n` : `Submitted ${formId}:\n`;
    void ctx.onAssistantAction?.(`${header}${lines.join("\n")}`.trim());
  };

  const formCtx: RenderCtx = { ...ctx, formBindings: bindings, submitForm };
  const fieldNodes = fieldsVal.map((f) => renderNode(f, formCtx));
  const actionNodes = actionsVal.length
    ? actionsVal.map((act) => renderNode(act, formCtx))
    : hasInlineButton
      ? []
      : [h("div", { class: "oui-buttons" }, h("button", { type: "submit", class: "btn small primary" }, "Submit"))];

  return h("form", {
    class: "oui-form",
    onsubmit: (e: Event) => {
      e.preventDefault();
      submitForm();
    },
  }, ...fieldNodes, errLine, ...actionNodes);
}

function renderFormControl(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
  const label = cfg ? asText(cfg.label) : asText(a[0]);
  const control = cfg ? cfg.control ?? cfg.input : a[1];
  const hint = cfg ? asText(cfg.hint) : asText(a[2]);
  const prevLen = ctx.formBindings?.length ?? 0;
  const controlNode = control ? renderNode(control, ctx) : document.createTextNode("");
  if (ctx.formBindings && ctx.formBindings.length > prevLen && label) {
    ctx.formBindings[ctx.formBindings.length - 1]!.label = label;
  }
  return h("div", { class: "oui-field" },
    label ? h("label", { class: "oui-label" }, label) : null,
    controlNode,
    hint ? h("span", { class: "oui-hint" }, hint) : null);
}

function renderInput(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
  const name = cfg ? asText(cfg.name) : asText(a[0]);
  const placeholder = cfg ? asText(cfg.placeholder) : asText(a[1]);
  const rawType = (cfg ? asText(cfg.type) : asText(a[2])).toLowerCase();
  const type = ["text", "email", "number", "date", "url", "tel"].includes(rawType) ? rawType : "text";
  const opts = cfg ?? (isOpenUiRecord(a[3]) ? a[3] : null);
  const required = Boolean(opts?.required);
  const initial = opts ? asText(opts.value ?? opts.defaultValue) : "";
  const input = h("input", {
    class: "oui-input",
    type,
    name: name || undefined,
    placeholder,
    value: initial,
    required: required || undefined,
    "aria-label": name || placeholder || "Input",
  }) as HTMLInputElement;
  if (initial) input.value = initial;
  ctx.formBindings?.push({
    name: name || "field",
    label: name || "field",
    required,
    read: () => input.value,
    focus: () => input.focus(),
  });
  return input;
}

function renderTextArea(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
  const name = cfg ? asText(cfg.name) : asText(a[0]);
  const placeholder = cfg ? asText(cfg.placeholder) : asText(a[1]);
  const opts = cfg ?? (isOpenUiRecord(a[2]) ? a[2] : null);
  const required = Boolean(opts?.required);
  const rows = Math.max(2, Math.min(10, asNum(opts?.rows) ?? 3));
  const initial = opts ? asText(opts.value ?? opts.defaultValue) : "";
  const ta = h("textarea", {
    class: "oui-textarea",
    rows,
    name: name || undefined,
    placeholder,
    required: required || undefined,
    "aria-label": name || placeholder || "Text",
  }) as HTMLTextAreaElement;
  if (initial) ta.value = initial;
  ctx.formBindings?.push({
    name: name || "notes",
    label: name || "notes",
    required,
    read: () => ta.value,
    focus: () => ta.focus(),
  });
  return ta;
}

function renderSelect(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
  const name = cfg ? asText(cfg.name) : asText(a[0]);
  const rawOpts = cfg ? asList(cfg.options) : asList(a[1]);
  const optsCfg = cfg ?? (isOpenUiRecord(a[2]) ? a[2] : null);
  const required = Boolean(optsCfg?.required);
  const initial = optsCfg ? asText(optsCfg.value ?? optsCfg.defaultValue) : "";
  const options = rawOpts.map((o) => {
    if (isOpenUiRecord(o)) return { value: asText(o.value ?? o.label), label: asText(o.label ?? o.value) };
    const s = asText(o);
    return { value: s, label: s };
  });
  const sel = h("select", {
    class: "oui-select",
    name: name || undefined,
    required: required || undefined,
    "aria-label": name || "Select",
  }, options.map((o) => h("option", { value: o.value }, o.label))) as HTMLSelectElement;
  if (initial) sel.value = initial;
  ctx.formBindings?.push({
    name: name || "choice",
    label: name || "choice",
    required,
    read: () => sel.value,
    focus: () => sel.focus(),
  });
  return sel;
}

function renderCheckbox(el: OpenUiElement, ctx: RenderCtx): HTMLElement {
  const a = el.args;
  const cfg = isOpenUiRecord(a[0]) ? a[0] : null;
  const name = cfg ? asText(cfg.name) : asText(a[0]);
  const label = cfg ? asText(cfg.label) : asText(a[1]) || name;
  const checked = Boolean(cfg ? cfg.checked : a[2]);
  const box = h("input", {
    type: "checkbox",
    name: name || undefined,
    checked: checked || undefined,
  }) as HTMLInputElement;
  box.checked = checked;
  ctx.formBindings?.push({
    name: name || label || "checkbox",
    label: label || name || "checkbox",
    required: false,
    read: () => (box.checked ? "Yes" : "No"),
    focus: () => box.focus(),
  });
  return h("label", { class: "oui-checkbox" }, box, h("span", null, label));
}
