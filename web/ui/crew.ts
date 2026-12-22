/** Crew character element (LOOK L2.2, L2.5): draws an agent by shape, pose and colour. */
import { h } from "../lib/dom.ts";
import { api } from "../lib/api.ts";
import { COLOR_VAR, agentGroups } from "../state.ts";
import { crewPose, crewShape } from "../lib/agents.ts";
import type { CrewPose, CrewShape } from "../lib/agents.ts";
import type { BotStatus } from "../types.ts";

export type CrewBot = Pick<BotStatus,
  "id" | "name" | "color" | "kind" | "path" | "state" | "unread" | "needs_review" | "last_error" | "paused">;
export type CrewOpts = { grounded?: boolean; label?: boolean; pose?: CrewPose; shape?: CrewShape };

const POSE_LABEL: Record<CrewPose, string> = {
  needs: "needs you",
  working: "working",
  replied: "replied",
  quiet: "quiet",
};

// Only the packaged client has content-addressed versions of the same drawings.
declare const __ROOMS_ART__: Record<string, string> | undefined;
const CREW_ASSETS = [
  "cube-needs", "cube-working", "cube-replied", "cube-quiet",
  "ball-needs", "ball-working", "ball-replied", "ball-quiet",
  "arch-needs", "arch-working", "arch-replied", "arch-quiet",
  "pebble-needs", "pebble-working", "pebble-replied", "pebble-quiet",
  "pencil", "speech",
];

type CrewLayers = { image: string; mask?: string };
type CrewPicture = {
  png: Blob;
  image: HTMLImageElement;
  mask?: HTMLImageElement;
  layers: Map<string, CrewLayers>;
};
const crewPictures = new Map<string, CrewPicture>();
let crewReady: Promise<void> | undefined;

function loadLocalImage(image: HTMLImageElement, png: Blob): Promise<void> {
  return new Promise((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Could not load a crew picture"));
    image.src = URL.createObjectURL(png);
  });
}

async function loadCrewPicture(name: string): Promise<void> {
  const version = typeof __ROOMS_ART__ !== "undefined" && document.documentElement.dataset.roomsAssets === "built"
    ? __ROOMS_ART__[name] : undefined;
  const asset = version ? `/web/rooms/crew/${name}.webp?v=${version}` : `/web/crew/${name}.png`;
  const png = await api.getBlob(asset, { timeoutMs: 8_000 });
  const image = new Image();
  const mask = name === "pencil" || name === "speech" ? undefined : new Image();
  if (mask) {
    // WebKit loads backgrounds and masks in different modes. Give each mode a stable
    // local URL backed by the same picture bytes.
    mask.crossOrigin = "anonymous";
  }
  try {
    // Let CSS choose the raster size. Decoding <img> at its natural size first changes
    // how WebKit samples the face's edge pixels.
    await Promise.all([loadLocalImage(image, png), mask && loadLocalImage(mask, png)]);
    crewPictures.set(name, { png, image, mask, layers: new Map() });
  } catch (error) {
    URL.revokeObjectURL(image.src);
    if (mask) URL.revokeObjectURL(mask.src);
    throw error;
  }
}

/** Start one load per picture and keep the original CSS URLs as a fallback on failure. */
export function preloadCrew(): Promise<void> {
  return crewReady ??= Promise.allSettled(CREW_ASSETS.map(loadCrewPicture)).then(() => {});
}

function cssImage(url: string | undefined): string | undefined {
  return url ? `url("${url}")` : undefined;
}

function pictureLayers(picture: CrewPicture | undefined, size: number): CrewLayers | undefined {
  if (!picture) return;
  const key = `${size}/${devicePixelRatio}/${screen.width}/${screen.height}`;
  const cached = picture.layers.get(key);
  if (cached) return cached;
  // WebKit can reuse the raster made for a 56px face when drawing the same PNG at
  // 52px, or keep a raster from the previous display. Use separate local URLs
  // for each size and display over the same picture bytes.
  const layers = picture.layers.size === 0
    ? { image: picture.image.src, mask: picture.mask?.src }
    : { image: URL.createObjectURL(picture.png), mask: picture.mask && URL.createObjectURL(picture.png) };
  picture.layers.set(key, layers);
  return layers;
}

function crewStyle(shape: CrewShape, pose: CrewPose, size: number, colour: string) {
  const layers = pictureLayers(crewPictures.get(`${shape}-${pose}`), size);
  return {
    "--crew-size": `${size}px`,
    "--crew-color": colour,
    "--crew-img": cssImage(layers?.image),
    "--crew-mask": cssImage(layers?.mask),
  };
}

export function crew(bot: CrewBot | undefined, size: number, opts: CrewOpts = {}): HTMLElement {
  const pose: CrewPose = opts.pose ?? (bot ? crewPose(bot) : "quiet");
  const shape: CrewShape = opts.shape ?? (bot ? crewShape(bot, agentGroups()) : "pebble");
  const paused = bot?.paused === true;
  const colour = bot && Object.hasOwn(COLOR_VAR, bot.color) ? COLOR_VAR[bot.color]! : COLOR_VAR.slate!;

  const a11y = opts.label && bot
    ? { role: "img", "aria-label": `${bot.name}, ${paused ? "paused" : POSE_LABEL[pose]}` }
    : { "aria-hidden": "true" };

  return h("span", {
    class: ["crew", shape, pose, paused && "paused", opts.grounded && "grounded"],
    style: crewStyle(shape, pose, size, colour),
    ...a11y,
  },
    h("span", { class: "crew-fig" }),
    (pose === "working" || pose === "replied") && size >= 40 ? h("span", {
      class: "crew-prop",
      style: { "--crew-prop-img": cssImage(pictureLayers(crewPictures.get(pose === "working" ? "pencil" : "speech"), size)?.image) },
    }) : null,
  );
}

/** Update an existing small (<40 px) crew element's shape, pose, paused state and colour in place. */
export function syncCrew(el: HTMLElement, bot: CrewBot | undefined, size: number, opts: CrewOpts = {}): void {
  const pose: CrewPose = opts.pose ?? (bot ? crewPose(bot) : "quiet");
  const shape: CrewShape = opts.shape ?? (bot ? crewShape(bot, agentGroups()) : "pebble");
  const paused = bot?.paused === true;
  const colour = bot && Object.hasOwn(COLOR_VAR, bot.color) ? COLOR_VAR[bot.color]! : COLOR_VAR.slate!;
  const nextClass = ["crew", shape, pose, paused && "paused", opts.grounded && "grounded"].filter(Boolean).join(" ");
  if (el.className !== nextClass) el.className = nextClass;
  for (const [name, value = ""] of Object.entries(crewStyle(shape, pose, size, colour))) {
    if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value);
  }
}
