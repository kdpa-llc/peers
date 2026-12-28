// Service worker: cache the app shell so the installed app opens instantly, and handle
// Web Push notifications and icon badge updates (TECHNICAL.md §12, ADR 0020). Data and
// script modules are never cached: /api, .ts, and .js stay network-only.
const VERSION = "peers-shell-v66";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(VERSION).then(async (c) => {
    // Fetch a clean address. The one in a window can contain a pairing code.
    const html = await fetch("/", { cache: "no-cache" });
    if (!html.ok) return;
    await c.put("/", html.clone());
    const pictures = new Set();
    const hrefs = [...(await html.text()).matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
    await Promise.all(hrefs.map(async (href) => {
      const css = await fetch(href, { cache: "no-cache" });
      if (!css.ok) return;
      await c.put(href, css.clone());
      for (const [url] of (await css.text()).matchAll(/\/web\/crew\/[a-z-]+\.(?:png|webp\?v=[0-9a-f]{16})/g)) pictures.add(url);
    }));
    await c.addAll([...pictures]);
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
  // Only the path is a key: a query can hold a pairing code or a search.
  const isShell = url.pathname === "/" || url.pathname === "/index.html";
  const art = url.pathname.startsWith("/web/crew/");
  const version = url.searchParams.get("v") || "";
  // The packaged art and stylesheet carry the hash of their content, so a kept copy is always right.
  const versioned = url.pathname.startsWith("/web/") && /^[0-9a-f]{16}$/.test(version);
  const cacheKey = isShell ? "/" : versioned ? url.pathname + "?v=" + version : url.pathname;
  const cacheMode = event.request.mode === "navigate" ? "no-store" : "no-cache";
  if (art || versioned) {
    event.respondWith(
      caches.match(cacheKey).then((hit) => hit ?? fetch(event.request.url).then((res) => {
        // A tab from before an update can ask for a version that is gone. The answer is then the
        // current file without "immutable", and must not be kept under the old address.
        if (res.ok && (!versioned || /\bimmutable\b/.test(res.headers.get("Cache-Control") || ""))) {
          const copy = res.clone();
          event.waitUntil(caches.open(VERSION).then(async (c) => {
            await c.put(cacheKey, copy);
            const old = (await c.keys()).filter((r) => {
              const kept = new URL(r.url);
              return kept.pathname === url.pathname && kept.pathname + kept.search !== cacheKey;
            });
            await Promise.all(old.map((r) => c.delete(r)));
          }).catch(() => {}));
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
        if (res.ok && (isShell || cacheKey.startsWith("/web/") || cacheKey === "/manifest.webmanifest")) {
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
      try {
        const u = new URL(c.url);
        return u.origin === self.location.origin
          && !u.pathname.startsWith("/api/")
          && !u.pathname.startsWith("/apps/");
      } catch { return false; }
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
