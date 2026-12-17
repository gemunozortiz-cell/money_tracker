// Control de Portafolio — service worker
//
// Goal: open instantly even when the Render server is asleep (cold start can
// take 30–60 s, and the request just hangs meanwhile).
//
//   - Navigation/HTML: network with a SHORT timeout (1.5 s). If the server
//     doesn't answer in time, the cached app shell is served at once and the
//     network response still lands in the cache in the background. When that
//     fresh shell is a different version, open pages get an "app-update"
//     message (index.html shows a "Actualizar" button) — new versions keep
//     arriving, the app never gets stuck on an old one.
//   - Hashed assets (/assets/*): cache-first (content-hashed by Vite). The
//     cache is trimmed so old versions' files don't pile up forever.
//   - /api/* GET: network with a timeout; on timeout/failure the last good
//     copy is served, marked with "X-SW-Stale: 1" so the app shows it as
//     "último conocido", never as live. Bounded: max entries + max age.
//     Only successful (2xx) responses are stored.
//   - Push notifications: show + focus/open app on click.

const VERSION = "v6";
const STATIC_CACHE = `portafolio-static-${VERSION}`;
const API_CACHE = `portafolio-api-${VERSION}`;

const NAV_TIMEOUT_MS = 1500;
const API_TIMEOUT_MS = 4000;
const MAX_STATIC_ENTRIES = 80;
const MAX_API_ENTRIES = 40;
const MAX_API_AGE_MS = 7 * 24 * 60 * 60 * 1000;

self.addEventListener("install", () => {
  // Activate immediately, don't wait for old SW to be released
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter(k => k !== STATIC_CACHE && k !== API_CACHE).map(k => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

/** Resolves with the fetch, or with `null` after `ms` (the fetch keeps going). */
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

/** Keep at most `max` entries (oldest first out; Cache keys keep insertion order). */
async function trimCache(name, max, keep = () => false) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  const removable = keys.filter((req) => !keep(req));
  const extra = removable.length - max;
  for (let i = 0; i < extra; i++) await cache.delete(removable[i]);
}

/** Store an API response with the time it was stored (re-inserting moves it to the end). */
async function putApi(request, response) {
  const body = await response.clone().arrayBuffer();
  const headers = new Headers(response.headers);
  headers.set("X-SW-Cached-At", String(Date.now()));
  const cache = await caches.open(API_CACHE);
  await cache.delete(request);
  await cache.put(request, new Response(body, { status: response.status, statusText: response.statusText, headers }));
  await trimCache(API_CACHE, MAX_API_ENTRIES);
}

/** Last good API copy, marked stale; `null` if none or too old. */
async function staleApi(request) {
  const cache = await caches.open(API_CACHE);
  const hit = await cache.match(request);
  if (!hit) return null;
  const at = Number(hit.headers.get("X-SW-Cached-At") || 0);
  if (!at || Date.now() - at > MAX_API_AGE_MS) {
    await cache.delete(request);
    return null;
  }
  const headers = new Headers(hit.headers);
  headers.set("X-SW-Stale", "1");
  return new Response(await hit.arrayBuffer(), { status: hit.status, statusText: hit.statusText, headers });
}

const offlineJson = () => new Response(JSON.stringify({ error: "offline", isLive: false }), {
  status: 503,
  headers: { "Content-Type": "application/json", "X-SW-Stale": "1" }
});

async function notifyUpdate() {
  const clients = await self.clients.matchAll({ type: "window" });
  for (const c of clients) c.postMessage({ type: "app-update" });
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  // ---------------- API ----------------
  if (url.pathname.startsWith("/api/")) {
    const network = fetch(request).then(async (res) => {
      if (res.ok) await putApi(request, res).catch(() => {});
      return res;
    });
    event.waitUntil(network.catch(() => {})); // keep refreshing the cache after a timeout
    event.respondWith((async () => {
      try {
        const res = await withTimeout(network, API_TIMEOUT_MS);
        if (res && res.ok) return res;
        return (await staleApi(request)) || res || offlineJson();
      } catch {
        return (await staleApi(request)) || offlineJson();
      }
    })());
    return;
  }

  // ---------------- App shell (HTML) ----------------
  const isNavigation = request.mode === "navigate" ||
    (request.headers.get("accept") || "").includes("text/html");
  if (isNavigation) {
    const shellKey = "/index.html";
    event.respondWith((async () => {
      const cache = await caches.open(STATIC_CACHE);
      const cached = await cache.match(shellKey);
      let servedCached = false;
      const network = fetch(request);
      // In the background: keep the cached shell up to date.
      const refresh = network.then(async (res) => {
        if (!res.ok || !(res.headers.get("content-type") || "").includes("text/html")) return;
        const fresh = await res.clone().text();
        const old = cached ? await cached.clone().text() : null;
        if (old === fresh) return;
        // Cache the new version's files BEFORE its shell, so a later cold
        // start never gets a shell whose scripts aren't available offline.
        const assets = [...new Set(fresh.match(/\/assets\/[^"'()\s]+/g) || [])];
        await cache.addAll(assets); // throws → old (complete) version stays cached
        await cache.put(shellKey, new Response(fresh, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
        // The page on screen came from the cache and the server has a newer version.
        if (servedCached && old !== null) await notifyUpdate();
      }).catch(() => {});
      event.waitUntil(refresh);
      if (!cached) return network; // first visit: nothing to show yet
      try {
        const res = await withTimeout(network, NAV_TIMEOUT_MS);
        if (res && res.ok) return res;
      } catch { /* offline → cached */ }
      servedCached = true;
      return cached.clone();
    })());
    return;
  }

  // ---------------- Static files ----------------
  // Hashed assets never change → cache-first. Other files: stale-while-revalidate.
  const hashed = url.pathname.startsWith("/assets/");
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached && hashed) return cached;
      const network = fetch(request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          event.waitUntil(
            caches.open(STATIC_CACHE)
              .then((c) => c.put(request, copy))
              .then(() => trimCache(STATIC_CACHE, MAX_STATIC_ENTRIES, (req) => new URL(req.url).pathname === "/index.html"))
              .catch(() => {})
          );
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});

// ============================================================
// PUSH NOTIFICATIONS
// ============================================================
self.addEventListener("push", (event) => {
  let payload = { title: "Control de Portafolio", body: "Tienes un recordatorio.", url: "/" };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch (e) {
    if (event.data) payload.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: "/icon.svg",
      badge: "/icon.svg",
      data: { url: payload.url || "/" },
      vibrate: [80, 40, 80],
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      // Focus an existing window if open
      for (const client of clients) {
        if ("focus" in client) return client.focus();
      }
      // Otherwise open a new one
      if (self.clients.openWindow) return self.clients.openWindow(targetUrl);
    })
  );
});
