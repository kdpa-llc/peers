/** Delivery choices belong to the reader. A subscription belongs to one device. */
import { api, ApiError } from "../lib/api.ts";
import { h } from "../lib/dom.ts";
import { fail, toast } from "../state.ts";
import type { PushPrefs } from "../types.ts";

function browserTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; }
  catch { return "UTC"; }
}

function setSwitch(button: HTMLButtonElement, on: boolean): void {
  button.classList.toggle("on", on);
  button.setAttribute("aria-checked", String(on));
}

// #40. A tab has one reader for the life of its document (#11). Keep saves
// with that reader across visits to Settings. Count completions so an earlier
// GET cannot replace a value confirmed while the response was in transit.
let revision = 0;
export function preferenceRevision(): number { return revision; }

function preference<K extends keyof PushPrefs>(key: K) {
  type Value = PushPrefs[K];
  let saved: Value;
  let completed = 0;
  const queue: Value[] = [];
  let editor: { host: HTMLElement; draw: (value: Value) => void } | undefined;

  async function flush(): Promise<void> {
    while (queue.length) {
      try {
        const { prefs } = await api.patch<{ prefs: PushPrefs }>("/api/push/prefs", {
          [key]: queue[0], ...(key === "quiet" ? { if_quiet: saved } : {}),
        });
        saved = prefs[key];
      } catch (err) {
        if (key === "quiet" && err instanceof ApiError && err.status === 409) {
          // Later edits were made against the same obsolete window.
          const body = err.body as { quiet?: PushPrefs["quiet"] };
          if (body?.quiet !== undefined) saved = body.quiet as Value;
          queue.length = 1;
        }
        if (queue.length === 1) {
          editor?.draw(saved);
          fail(err);
        }
      }
      completed = ++revision;
      queue.shift();
    }
    editor?.host.removeAttribute("aria-busy");
    editor = undefined;
  }

  return (prefs: PushPrefs, readAt: number, host: HTMLElement, draw: (value: Value) => void) => {
    if (!queue.length && completed <= readAt) saved = prefs[key];
    draw(queue.length ? queue[queue.length - 1]! : saved);
    function bind(): void {
      editor = { host, draw };
      host.setAttribute("aria-busy", "true");
    }
    if (queue.length) bind();
    return (next: Value): void => {
      bind();
      draw(next);
      if (queue.push(next) === 1) void flush();
    };
  };
}

const controls = {
  asks: preference("asks"), waiting: preference("waiting"), replies: preference("replies"),
  failures: preference("failures"), brief: preference("brief"), quiet: preference("quiet"),
};

export function pushPreferences(prefs: PushPrefs, unavailable: boolean, readAt: number): HTMLElement[] {
  function kind(key: Exclude<keyof PushPrefs, "quiet">, label: string): HTMLElement {
    const button = h("button", {
      type: "button", class: "switch", role: "switch", "aria-label": label,
      dataset: { tap: "extended", pushKind: key },
    });
    const save = controls[key](prefs, readAt, button, (on: boolean | undefined) => setSwitch(button, !!on));
    button.addEventListener("click", () => save(button.getAttribute("aria-checked") !== "true"));
    return h("div", { class: "switch-row" },
      h("div", { class: "switch-info" }, h("div", { class: "switch-label" }, label)), button);
  }

  const switches = h("div", { class: ["push-switches", unavailable && "is-unavailable"] },
    unavailable ? h("p", { class: "push-paused-note" }, "Saved preferences — delivery is paused until notifications are enabled.") : null,
    kind("asks", "An agent asks a question"),
    kind("waiting", "An agent needs your OK"),
    kind("replies", "An agent replied"),
    kind("failures", "A run failed"),
    typeof prefs.brief === "boolean" ? kind("brief", "Morning brief") : null);

  const deviceZone = browserTimeZone();
  let quiet = prefs.quiet;
  let zone = quiet?.tz ?? deviceZone;
  const toggle = h("button", {
    type: "button", class: "switch", role: "switch", "aria-label": "Quiet hours",
    dataset: { tap: "extended", pushQuiet: "1" },
  });
  const from = h("input", { type: "time", value: "22:00", "aria-label": "Quiet hours from" });
  const to = h("input", { type: "time", value: "07:00", "aria-label": "Quiet hours to" });
  const fields = h("div", { class: "push-quiet-fields" },
    h("label", { class: "field" }, h("span", { class: "label" }, "From"), from),
    h("label", { class: "field" }, h("span", { class: "label" }, "To"), to));
  const clock = h("p", { class: "push-quiet-tz", role: "status", tabindex: -1 });
  const useDevice = h("button", { type: "button", class: "btn small push-device-zone" }, "Use " + deviceZone);
  const block = h("div", { class: ["push-quiet", unavailable && "is-unavailable"] },
    h("div", { class: "switch-row" },
      h("div", { class: "switch-info" },
        h("div", { class: "switch-label" }, "Quiet hours"),
        h("span", { class: "switch-desc" }, "Hold notifications on all your devices.")),
      toggle),
    fields, clock, useDevice);

  const save = controls.quiet(prefs, readAt, block, next => {
    quiet = next;
    if (next) {
      zone = next.tz;
      if (from.value !== next.from) from.value = next.from;
      if (to.value !== next.to) to.value = next.to;
    }
    setSwitch(toggle, !!next);
    from.disabled = to.disabled = !next;
    fields.classList.toggle("is-off", !next);
    const label = "Time zone · " + zone;
    if (clock.textContent !== label) clock.textContent = label;
    useDevice.hidden = !next || zone === deviceZone;
  });

  function changeTime(): void {
    if (!quiet) return;
    if (!from.value || !to.value || from.value === to.value) {
      toast(!from.value || !to.value ? "Enter both times" : "Quiet hours start and end must be different", { error: true });
      from.value = quiet.from;
      to.value = quiet.to;
      return;
    }
    save({ from: from.value, to: to.value, tz: zone });
  }
  from.addEventListener("change", changeTime);
  to.addEventListener("change", changeTime);
  toggle.addEventListener("click", () => save(quiet ? null : { from: from.value, to: to.value, tz: zone }));
  useDevice.addEventListener("click", () => {
    if (!quiet) return;
    save({ ...quiet, tz: deviceZone });
    clock.focus();
  });
  return [switches, block];
}
