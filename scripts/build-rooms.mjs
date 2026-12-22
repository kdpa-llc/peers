/**
 * Prepare the installed module and the optional Rooms styles and art (ADR 0043).
 * Source checkouts still serve individual modules. No generated files live in web/.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { build, transform } from "esbuild";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { roomFeatures, roomStyleNames } from "../web/lib/rooms.ts";

const repo = join(import.meta.dirname, "..");
const source = join(repo, "web");
const dest = join(repo, "dist", "rooms");
await mkdir(join(dest, "crew"), { recursive: true });

const html = await readFile(join(source, "index.html"), "utf8");
const links = [...html.matchAll(/<link rel="stylesheet" href="\/web\/styles\/([\w-]+\.css)">/g)];
const sheets = links.map((link) => link[1]);
assert.ok(sheets.includes("tokens.css") && sheets.includes("crew.css"));
const features = (await readdir(join(source, "styles"))).filter((name) => /^rooms-[a-z]+\.css$/.test(name));
const trial = roomStyleNames(new Set(roomFeatures)).map((name) => name + ".css");
assert.deepEqual(features.sort(), [...trial].sort());
sheets.push("rooms.css", ...trial);
const css = await Promise.all(sheets.map((file) => readFile(join(source, "styles", file), "utf8")));
const versions = {};

// Keep the original PNGs in the package. Encode a smaller raster for the same CSS
// hard-light/mask pair at phone sizes. The largest face is 76 × 5/3 CSS pixels.
for (const file of await readdir(join(source, "crew"))) {
  if (!file.endsWith(".png")) continue;
  const image = await loadImage(join(source, "crew", file));
  const side = Math.min(image.width, 288);
  const canvas = createCanvas(side, side);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, side, side);
  const bytes = await canvas.encode("webp", 86);
  versions[file.slice(0, -4)] = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  await writeFile(join(dest, "crew", file.replace(".png", ".webp")), bytes);
}

const styles = css.join("\n").replaceAll(/\/web\/crew\/([\w-]+)\.png/g, (_, name) => {
  assert.ok(versions[name]);
  return "/web/rooms/crew/" + name + ".webp?v=" + versions[name];
});
const { code } = await transform(styles, { loader: "css", minifyWhitespace: true, legalComments: "none" });
await writeFile(join(dest, "style.css"), code);
await build({
  entryPoints: [join(source, "app.ts")], outfile: join(dest, "client.js"),
  bundle: true, format: "esm", target: "es2022", minify: true, legalComments: "none",
  define: { __ROOMS_ART__: JSON.stringify(versions) },
});

// Keep the original styles and full-size artwork on the standard route. The
// module is shared, so the inactive trial incurs no extra request waterfall.
const standard = html.replace('src="/web/app.ts"', 'src="/web/rooms/client.js"');
assert.ok(standard.includes('src="/web/rooms/client.js"'));
await writeFile(join(dest, "standard.html"), standard);

const shell = standard.replace('<html lang="en">', '<html lang="en" data-rooms-assets="built">')
  .replace(links[0][0], '<link rel="stylesheet" href="/web/rooms/style.css">')
  .replace(/\s*<link rel="stylesheet" href="\/web\/styles\/[\w-]+\.css">/g, "");
assert.ok(shell.includes('src="/web/rooms/client.js"'));
await writeFile(join(dest, "index.html"), shell);
// A server can opt its own fresh tabs into Rooms. A static marker gives
// this response its own ETag without varying by user or reading a cookie.
const preferred = shell.replace('data-rooms-assets="built"', 'data-rooms-assets="built" data-rooms-default="all"');
assert.notEqual(preferred, shell);
await writeFile(join(dest, "preferred.html"), preferred);
