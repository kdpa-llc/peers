/**
 * Prepare native-size review pairs from rooms-shots.mjs. Only show the
 * reviewer the numbered PNGs in the new directory, never the key beside it.
 * node scripts/rooms-pairs.mjs /path/to/frames /path/to/fresh-board [chromium|webkit]
 */
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [, , input, output, browser = "chromium"] = process.argv;
assert.ok(input && output && ["chromium", "webkit"].includes(browser), "Supply the frames directory and a new board directory.");
const dest = resolve(output);
const keyFile = dest + ".json";
assert.ok(!existsSync(dest) && !existsSync(keyFile), "Choose a new directory. Existing comparisons must stay intact.");
const manifest = JSON.parse(readFileSync(join(input, "geometry-" + browser + ".json"), "utf8"));
const screens = [
  "day-393-home", "day-393-tasks", "day-393-note", "day-393-new", "day-393-files", "day-393-settings",
  "day-393-team", "day-393-working", "night-393-home", "night-393-working",
  "day-1440-home", "day-1440-tasks", "day-1440-note", "night-1440-working", "night-1440-settings",
  "night-320-home", "day-360-new", "night-820-tasks", "day-1180-note",
];
for (let i = screens.length - 1; i > 0; i--) {
  const j = randomInt(i + 1);
  [screens[i], screens[j]] = [screens[j], screens[i]];
}
const board = screens.map((screen, index) => {
  const pair = String(index + 1).padStart(2, "0");
  const rooms = randomInt(2) ? "A" : "B";
  const [theme, width, state] = screen.split("-");
  const frames = ["A", "B"].map((side) => {
    const variant = side === rooms ? "all" : "off";
    const stem = [variant, browser, screen].join("-");
    const rows = manifest.filter((row) => row.stem === stem);
    assert.equal(rows.length, 1, "Need one frame for " + stem);
    const [row] = rows;
    assert.equal(row.rooms, variant);
    assert.equal(row.theme, theme);
    assert.equal(row.width, Number(width));
    assert.equal(row.state, state);
    const image = readFileSync(join(input, stem + ".png"));
    assert.equal(image.readUInt32BE(16), row.width, stem + " width");
    assert.equal(image.readUInt32BE(20), row.height, stem + " height");
    return { row, name: pair + side };
  });
  for (const field of ["signature", "role", "height", "focus"]) {
    assert.ok(frames[0].row[field], "Missing " + field + " for " + screen);
    assert.equal(frames[0].row[field], frames[1].row[field], "Unmatched " + field + " for " + screen);
  }
  return { pair, screen, rooms, frames };
});
mkdirSync(dest);
for (const { frames } of board) {
  for (const { row, name } of frames) {
    copyFileSync(join(input, row.stem + ".png"), join(dest, name + ".png"), constants.COPYFILE_EXCL);
  }
}
writeFileSync(keyFile, JSON.stringify(board.map(({ frames, ...key }) => key), null, 2) + "\n", { flag: "wx" });
console.log(board.length, "pairs ready. Keep the adjacent JSON key separate from the PNGs.");
