// Browser-side stroke replay. The page dispatches through its own hit test so the
// first down can run in the same task as a note redraw.
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { openForm, openNote, playwright, ROOT, startDemo } from "./ink-probe.mjs";

export async function redrawnStrokes(page, { count, delays, types, failFast = true }) {
  return page.evaluate(async ({ count, delays, types, failFast }) => {
    const { store } = await import("/web/state.ts");
    const { closeComment } = await import("/web/ui/comments.ts");
    const { flushPageComments } = await import("/web/ui/comment-drafts.ts");
    const { api } = await import("/web/lib/api.ts");
    const { get, post, del, upload } = api;
    const rows = [];
    const writes = new Map();
    // No empty drafts or snapshots need to reach the demo server. Leave notes read
    // by the rest of the journey and all UI and draft code in place.
    api.get = (path, ...args) => path.startsWith("/api/annotations?") ? Promise.resolve({ notes: [...writes.values()] }) : get(path, ...args);
    api.post = async (path, draft, ...args) => {
      if (path !== "/api/annotations") return post(path, draft, ...args);
      const saved = { ...draft, annotation_id: draft.client_key, status: "draft" };
      writes.set(saved.annotation_id, saved);
      return saved;
    };
    api.del = async (path, ...args) => {
      if (!path.startsWith("/api/annotations/")) return del(path, ...args);
      writes.delete(path.split("/").at(-1));
    };
    api.upload = (path, ...args) => path === "/api/attachments" ? Promise.resolve({ attachment_id: null }) : upload(path, ...args);

    const oldTool = store.get().tool;
    const paragraph = () => [...document.querySelectorAll(".page-body p[data-line]")].find((el) => el.textContent.includes("Content locks"));
    const target = () => paragraph()?.getBoundingClientRect();
    const replay = (svg, startX, startY, pointerType) => {
      const pointer = (type, x, y) => new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType, pointerId: 41, isPrimary: true,
        clientX: x, clientY: y, buttons: type === "pointerup" ? 0 : 1,
      });
      // Untrusted events have no native pointer ID to capture. Deliver move and up
      // to the captured element, as the browser does for a real stroke.
      svg.setPointerCapture = () => {};
      const hit = document.elementFromPoint(startX, startY);
      hit?.dispatchEvent(pointer("pointerdown", startX, startY));
      delete svg.setPointerCapture;
      if (!svg.querySelector(".mark.draft path")) return `down hit ${hit?.localName}.${hit?.getAttribute("class")}`;
      svg.dispatchEvent(pointer("pointermove", startX + 28, startY + 12));
      // The real timer groups consecutive strokes. Run that callback now so the
      // check waits for the sheet state without sleeping 700 ms per stroke.
      const setTimeout = window.setTimeout;
      let finish;
      try {
        window.setTimeout = (fn, delay, ...args) => {
          if (delay !== 700) return setTimeout.call(window, fn, delay, ...args);
          finish = () => fn(...args);
          return 0;
        };
        svg.dispatchEvent(pointer("pointerup", startX + 28, startY + 12));
      } finally {
        window.setTimeout = setTimeout;
      }
      finish?.();
      const sheet = document.querySelector(".comment-pop textarea");
      if (!sheet || sheet.getBoundingClientRect().width === 0) return "the sheet did not open";
      const mark = svg.querySelector(".mark[data-key] path");
      if (!mark) return "the completed mark is missing";
      const point = mark.getPointAtLength(0).matrixTransform(mark.getScreenCTM());
      const end = mark.getPointAtLength(mark.getTotalLength()).matrixTransform(mark.getScreenCTM());
      if (Math.hypot(point.x - startX, point.y - startY) > 0.1 ||
          Math.hypot(end.x - startX - 28, end.y - startY - 12) > 0.1) {
        return `misplaced mark at ${point.x}, ${point.y} through ${end.x}, ${end.y}; intended ${startX}, ${startY} through ${startX + 28}, ${startY + 12}`;
      }
      const hl = document.querySelector(".target-hl:not(.hidden)");
      if (!hl || getComputedStyle(hl).pointerEvents !== "none") return "the target highlight is missing or takes the pointer";
      return null;
    };

    try {
      await document.fonts.ready;
      paragraph()?.scrollIntoView({ block: "center", inline: "nearest" });
      if (!target()) throw new Error("D1 check: the target paragraph is missing");
      for (const pointerType of types) for (const delay of delays) {
        const row = { pointerType, delay, drawn: 0, misses: [], maxActualMs: 0 };
        for (let run = 0; run < count; run++) {
          const oldFrame = document.querySelector(".page-frame");
          const attempt = new Promise((resolve, reject) => {
            const stop = store.on(["page"], () => {
              stop();
              const changedAt = performance.now();
              const stroke = () => {
                const actual = performance.now() - changedAt;
                try {
                  const svg = document.querySelector(".page-frame.drawing .ink-layer");
                  if (!svg || svg.parentElement === oldFrame) throw new Error("D1 check: the page did not redraw");
                  const rect = target();
                  resolve({ actual, error: replay(svg, Math.round(rect.left + 36), Math.round(rect.top + rect.height / 2), pointerType) });
                } catch (error) {
                  reject(error);
                } finally {
                  closeComment(true);
                }
              };
              if (delay) window.setTimeout(stroke, delay);
              else stroke();
            });
          });
          store.set({ page: { ...store.get().page }, tool: "pen" });
          const { actual, error } = await attempt;
          row.maxActualMs = Math.max(row.maxActualMs, actual);
          if (error) {
            if (failFast) throw new Error(`stroke ${run + 1}/${count}, ${pointerType} at ${delay} ms: ${error}`);
            row.misses.push(error);
          } else {
            row.drawn++;
          }
        }
        row.maxActualMs = Math.round(row.maxActualMs * 10) / 10;
        rows.push(row);
      }
      return rows;
    } finally {
      closeComment(true);
      await flushPageComments(store.get().page.path);
      Object.assign(api, { get, post, del, upload });
      store.set({ tool: oldTool });
    }
  }, { count, delays, types, failFast });
}

export async function checkInkJourney(page, engine) {
  const started = performance.now();
  let deadline;
  try {
    await Promise.race([
      redrawnStrokes(page, { count: 10, delays: [0], types: ["mouse", "touch"] }),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("D1 ink stage exceeded 5 seconds")), 5000);
      }),
    ]);
    console.log(`✔ ${engine}: 20 first strokes after a redraw (${Math.round(performance.now() - started)} ms)`);
  } finally {
    clearTimeout(deadline);
  }
}

async function benchmark(root, port, engines, journey) {
  const demo = await startDemo(root, port);
  try {
    for (const engine of engines) {
      const browser = await playwright(root)[engine].launch();
      try {
        const page = await openForm(browser, "sideways", demo);
        await openNote(page, demo);
        if (journey) {
          for (let run = 0; run < journey; run++) await checkInkJourney(page, engine);
          continue;
        }
        const rows = await redrawnStrokes(page, {
          count: 100, delays: [0, 1, 2, 4, 8, 16], types: ["mouse", "touch"], failFast: false,
        });
        for (const { pointerType, delay, drawn, misses, maxActualMs } of rows) {
          console.log(`${engine} ${pointerType} +${delay} ms: ${drawn}/100, max actual ${maxActualMs} ms${misses.length ? `; ${misses[0]}` : ""}`);
        }
        if (rows.some((row) => row.misses.length)) process.exitCode = 1;
      } finally {
        await browser.close();
      }
    }
  } finally {
    await demo.stop();
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const journeyFlag = args.indexOf("--journey");
  const journey = journeyFlag >= 0 ? Number(args.splice(journeyFlag, 2)[1]) : 0;
  const [root = ROOT, port = "22504", engine] = args;
  await benchmark(resolve(root), Number(port), engine ? [engine] : ["chromium", "webkit"], journey);
}
