import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chatSheetHeight, measureKeyboardViewport, readKeyboardViewport } from "../web/lib/viewport.ts";

describe("keyboard room (LAYOUT.md C14.4, C15.2, C15.3)", () => {
  it("measures an unzoomed keyboard and accounts for viewport panning", () => {
    assert.deepEqual(measureKeyboardViewport(852, { height: 520, offsetTop: 20, scale: 1 }),
      { room: 520, kb: 312, kbOpen: true });
  });

  it("counts the iOS keyboard pan once when positioning a fixed sheet", (t) => {
    const viewport = { height: 306, offsetTop: 239, scale: 1 };
    const globals = { document: { documentElement: { clientHeight: 678 } },
      innerHeight: 439, visualViewport: viewport };
    for (const [key, value] of Object.entries(globals)) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, value });
      t.after(() => {
        if (previous) Object.defineProperty(globalThis, key, previous);
        else Reflect.deleteProperty(globalThis, key);
      });
    }
    assert.deepEqual(readKeyboardViewport(), { room: 306, kb: 133, kbOpen: true });
    viewport.offsetTop = 0;
    assert.deepEqual(readKeyboardViewport(), { room: 306, kb: 372, kbOpen: true });
  });

  for (const scale of [1, 1.5, 2, 3]) {
    it(`tells pinch zoom from a keyboard at scale ${scale}, including while panned`, () => {
      const height = 552 / scale;
      for (const offsetTop of [0, 60, 300]) {
        assert.deepEqual(measureKeyboardViewport(852, { height: 852 / scale, offsetTop, scale }),
          { room: 852, kb: 0, kbOpen: false });
        assert.deepEqual(measureKeyboardViewport(852, { height, offsetTop, scale }),
          { room: height, kb: Math.round(852 - height - offsetTop), kbOpen: true },
          `keyboard not found at scale ${scale}, pan ${offsetTop}`);
      }
    });
  }
});

describe("chatSheetHeight (LAYOUT.md C15.3)", () => {
  it("never exceeds the visible room above the keyboard", () => {
    for (let room = 140; room <= 520; room += 10) {
      const h = chatSheetHeight(room, true, false);
      assert.ok(h <= room, `expected ${h} <= ${room}`);
      assert.ok(h > 0, `expected ${h} > 0`);
      const sideH = chatSheetHeight(room, true, true);
      assert.equal(sideH, room);
    }
  });

  it("keeps 72% when plenty of room is available and uses full room when tight", () => {
    assert.equal(chatSheetHeight(520, true, false), Math.round(520 * 0.72));
    assert.equal(chatSheetHeight(140, true, false), 140);
    assert.equal(chatSheetHeight(200, true, false), 200);
    assert.equal(chatSheetHeight(0, true, false), 0);
  });
});
