/**
 * Guards the crew character and prop PNGs served from web/crew/ (LOOK L2.1).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const CREW = join(import.meta.dirname, "..", "web", "crew");
const SHAPES = ["cube", "ball", "arch", "pebble"] as const;
const POSES = ["needs", "working", "replied", "quiet"] as const;
const PROPS = ["pencil.png", "speech.png"] as const;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("every shape has every pose", () => {
  for (const shape of SHAPES) {
    for (const pose of POSES) {
      const file = `${shape}-${pose}.png`;
      assert.ok(existsSync(join(CREW, file)), `missing ${file}`);
    }
  }
});

test("the pictures are PNG files of the right size", () => {
  const expected: { file: string; size: number }[] = [
    ...SHAPES.flatMap((shape) => POSES.map((pose) => ({ file: `${shape}-${pose}.png`, size: 512 }))),
    ...PROPS.map((file) => ({ file, size: 256 })),
  ];

  for (const { file, size } of expected) {
    const header = readFileSync(join(CREW, file)).subarray(0, 24);
    assert.equal(header.length, 24, `${file} is shorter than 24 bytes`);
    assert.ok(header.subarray(0, 8).equals(PNG_SIG), `${file} does not have the PNG signature`);
    const width = header.readUInt32BE(16);
    const height = header.readUInt32BE(20);
    assert.equal(width, size, `${file} width is ${width}, expected ${size}`);
    assert.equal(height, size, `${file} height is ${height}, expected ${size}`);
  }
});
