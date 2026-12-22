// Service worker: cache the app shell so the installed app opens instantly, and handle
// Web Push notifications and icon badge updates (TECHNICAL.md §12, ADR 0020). Data and
// script modules are never cached: /api, .ts, and .js stay network-only.
const VERSION = "peers-shell-v61";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(VERSION).then(async (c) => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const explicit = windows.some((w) => ["all", "1"].includes(new URL(w.url).searchParams.get("rooms")));
    const entry = explicit ? "/?rooms=all" : "/";
    // A plain launch may also use the built client. Fetch a clean app URL
    // instead of caching the location of a window, which can contain a code.
    const html = await fetch(entry, { cache: "no-cache" });
    const compact = html.ok && (await html.clone().text()).includes('data-rooms-assets="built"');
    if (html.ok) await c.put(entry, html);
    if (compact) {
      const css = await fetch("/web/rooms/style.css");
      if (css.ok) {
        const pictures = new Set((await css.clone().text()).match(/\/web\/rooms\/crew\/[a-z-]+\.webp\?v=[0-9a-f]{16}/g));
        await c.put("/web/rooms/style.css", css);
        await c.addAll([...pictures]);
      }
      return;
    }
    return c.addAll([
    "/web/styles/tokens.css",
    "/web/styles/base.css",
    "/web/styles/crew.css",
    "/web/styles/sidebar.css",
    "/web/styles/page.css",
    "/web/styles/chat.css",
    "/web/styles/home.css",
    "/web/styles/overlays.css",
    "/web/styles/responsive.css",
    "/web/styles/features.css",
    "/web/styles/runs.css",
    "/web/styles/rail.css",
    "/web/styles/duo.css",
    "/web/styles/deleted.css",
    "/web/styles/needs.css",
    "/web/styles/openui.css",
    "/web/crew/cube-needs.png",
    "/web/crew/cube-working.png",
    "/web/crew/cube-replied.png",
    "/web/crew/cube-quiet.png",
    "/web/crew/ball-needs.png",
    "/web/crew/ball-working.png",
    "/web/crew/ball-replied.png",
    "/web/crew/ball-quiet.png",
    "/web/crew/arch-needs.png",
    "/web/crew/arch-working.png",
    "/web/crew/arch-replied.png",
    "/web/crew/arch-quiet.png",
    "/web/crew/pebble-needs.png",
    "/web/crew/pebble-working.png",
    "/web/crew/pebble-replied.png",
    "/web/crew/pebble-quiet.png",
    "/web/crew/pencil.png",
    "/web/crew/speech.png",
    ]);
  }).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("peers-shell-") && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  // App frames (/apps/), data, and source modules are never cached or intercepted here.
  if (
    // No app shell fallback for a misdirected OAuth or MCP request (#34).
    /^\/(?:mcp|authorize|token|revoke|register|\.well-known\/(?:oauth-authorization-server|oauth-protected-resource|openid-configuration))(?:\/|$)/i.test(url.pathname) ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/apps/") ||
    url.searchParams.has("pair") ||
    url.pathname.endsWith(".ts") ||
    url.pathname.endsWith(".js") ||
    url.pathname.endsWith(".mjs") ||
    url.pathname.startsWith("/src/vault/") ||
    url.pathname.startsWith("/vendor/")
  ) {
    return;
  }
  // Keep only allowlisted presentation keys. No session, search or pairing data.
  const isShell = url.pathname === "/" || url.pathname === "/index.html";
  const trial = url.searchParams.get("rooms");
  const entry = !isShell ? null : trial === null ? "/" : ["1", "all"].includes(trial) ? "/?rooms=all" : "/?rooms=off";
  const art = url.pathname.startsWith("/web/rooms/crew/") && /^[0-9a-f]{16}$/.test(url.searchParams.get("v") || "");
  const cacheKey = entry ?? (art ? url.pathname + "?v=" + url.searchParams.get("v") : url.pathname);
  const cacheMode = event.request.mode === "navigate" ? "no-store" : "no-cache";
  if (art || cacheKey.startsWith("/web/crew/")) {
    event.respondWith(
      caches.match(cacheKey).then((hit) => hit ?? fetch(event.request.url).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(cacheKey, copy)).catch(() => {});
        }
        return res;
      })),
    );
    return;
  }
  // Network first, so a running server always serves the current client; the cache only
  // covers the moment the computer running Peers is unreachable.
  event.respondWith(
    fetch(event.request.url, { cache: cacheMode, credentials: "same-origin" })
      .then((res) => {
        if (res.ok && (entry || cacheKey.startsWith("/web/") || cacheKey === "/manifest.webmanifest")) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(cacheKey, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(cacheKey).then((hit) => {
        if (hit) return hit;
        if (event.request.mode === "navigate") {
          return caches.match("/").then((root) => root ?? Response.error());
        }
        return Response.error();
      })),
  );
});

// ------------------------------------------------------------------ Web Push (ADR 0020)

function base64UrlToUint8Array(base64Url) {
  const pad = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const b64 = (base64Url + pad).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function updateBadge(badge) {
  if (typeof badge !== "number" || !Number.isFinite(badge)) return Promise.resolve();
  const nav = self.navigator;
  if (!nav) return Promise.resolve();
  if (badge > 0 && typeof nav.setAppBadge === "function") {
    return nav.setAppBadge(Math.floor(badge)).catch(() => {});
  }
  if (badge <= 0 && typeof nav.clearAppBadge === "function") {
    return nav.clearAppBadge().catch(() => {});
  }
  if (badge <= 0 && typeof nav.setAppBadge === "function") {
    return nav.setAppBadge(0).catch(() => {});
  }
  return Promise.resolve();
}

function sameOriginAppUrl(raw) {
  if (typeof raw !== "string" || !raw) return new URL("/", self.location.origin);
  try {
    const parsed = new URL(raw, self.location.origin);
    if (parsed.origin === self.location.origin) return parsed;
  } catch {
    // invalid URL
  }
  return new URL("/", self.location.origin);
}

self.addEventListener("push", (event) => {
  let payload = null;
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        const text = event.data.text();
        if (text) payload = { title: "Peers", body: text };
      } catch {
        payload = null;
      }
    }
  }
  const title = payload && typeof payload.title === "string" && payload.title.trim()
    ? payload.title
    : "Peers";
  const body = payload && typeof payload.body === "string"
    ? payload.body
    : "Open Peers to check your agents.";
  const kind = payload && typeof payload.kind === "string" ? payload.kind : "fallback";
  const tag = payload && typeof payload.tag === "string" && payload.tag ? payload.tag : "peers";
  const parsedUrl = payload && typeof payload.url === "string"
    ? sameOriginAppUrl(payload.url)
    : new URL("/#/today", self.location.origin);
  const url = `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;
  const badge = payload && typeof payload.badge === "number" ? payload.badge : undefined;

  // Always show a visible notification on every push, as browsers (especially Safari) require.
  event.waitUntil(Promise.all([
    self.registration.showNotification(title, {
      body,
      tag,
      icon: "/web/icons/icon-192.png",
      badge: "/web/icons/icon-192.png",
      data: { url, kind, tag },
    }),
    updateBadge(badge),
  ]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const parsed = sameOriginAppUrl(typeof data.url === "string" ? data.url : "/");
  const targetUrl = parsed.href;
  const targetPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;

  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const sameOrigin = list.filter((c) => {
      try { return new URL(c.url).origin === self.location.origin; } catch { return false; }
    });
    const client = sameOrigin.find((c) => c.focused) || sameOrigin.find((c) => c.visibilityState === "visible") || sameOrigin[0];
    if (client) {
      try { await client.focus(); } catch { /* ignore */ }
      client.postMessage({ type: "peers:open", url: targetPath });
      return;
    }
    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl);
    }
  })());
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    try {
      let sub = event.newSubscription;
      if (!sub) {
        let key = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey;
        if (!key) {
          const res = await fetch("/api/push", { credentials: "same-origin" });
          if (!res.ok) return;
          const info = await res.json();
          if (!info || !info.available || typeof info.public_key !== "string") return;
          key = base64UrlToUint8Array(info.public_key);
        }
        sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        });
      }
      const json = sub && typeof sub.toJSON === "function" ? sub.toJSON() : null;
      if (!json || !json.endpoint || !json.keys || !json.keys.p256dh || !json.keys.auth) return;
      await fetch("/api/push/subscription", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Peers": "1" },
        body: JSON.stringify({
          endpoint: json.endpoint,
          keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        }),
      });
    } catch {
      // Best effort; Settings reflects the live state on next open.
    }
  })());
});
