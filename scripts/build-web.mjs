/**
 * Bundle the web client for the installed package: one module, one stylesheet
 * and smaller crew pictures (ADR 0043). A source checkout keeps serving the
 * individual files in web/, so nothing here is needed for development.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { build, transform } from "esbuild";

const repo = join(import.meta.dirname, "..");
const source = join(repo, "web");
const dest = join(repo, "dist", "web");
await mkdir(join(dest, "crew"), { recursive: true });

const html = await readFile(join(source, "index.html"), "utf8");
const links = [...html.matchAll(/<link rel="stylesheet" href="\/web\/styles\/([\w-]+\.css)">/g)];
const sheets = links.map((link) => link[1]);
assert.deepEqual([...sheets].sort(), (await readdir(join(source, "styles"))).filter((name) => name.endsWith(".css")).sort(),
  "index.html links every stylesheet once");
const css = await Promise.all(sheets.map((file) => readFile(join(source, "styles", file), "utf8")));

// The original PNGs stay in the package. These are a smaller raster for the same CSS
// hard-light and mask pair. The largest face is 76 × 5/3 CSS pixels.
const versions = {};
for (const file of await readdir(join(source, "crew"))) {
  if (!file.endsWith(".png")) continue;
  const image = await loadImage(join(source, "crew", file));
  const side = Math.min(image.width, 288);
  const canvas = createCanvas(side, side);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, side, side);
  const bytes = await canvas.encode("webp", 86);
  const name = file.slice(0, -4);
  versions[name] = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  await writeFile(join(dest, "crew", name + ".webp"), bytes);
}

const styles = css.join("\n").replaceAll(/\/web\/crew\/([\w-]+)\.png/g, (_, name) => {
  assert.ok(versions[name], name);
  return `/web/crew/${name}.webp?v=${versions[name]}`;
});
const { code } = await transform(styles, { loader: "css", minifyWhitespace: true, legalComments: "none" });
await writeFile(join(dest, "style.css"), code);
await build({
  entryPoints: [join(source, "app.ts")], outfile: join(dest, "client.js"),
  bundle: true, format: "esm", target: "es2022", minify: true, legalComments: "none",
  define: { __CREW_ART__: JSON.stringify(versions) },
});

const page = html.replace('src="/web/app.ts"', 'src="/web/client.js"')
  .replace(links[0][0], '<link rel="stylesheet" href="/web/style.css">')
  .replace(/\s*<link rel="stylesheet" href="\/web\/styles\/[\w-]+\.css">/g, "");
assert.ok(page.includes('src="/web/client.js"') && page.includes('href="/web/style.css"'));
await writeFile(join(dest, "index.html"), page);
