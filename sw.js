/**
 * Service Worker for MH Crew Trip Form Builder PWA.
 *
 * Responsibilities:
 * 1. Intercept POST requests from the OS Share sheet (./share-target),
 *    persist the shared PDF inside Cache Storage, and redirect to ./index.html?shared=1.
 * 2. Safely precache app shell files without failing installation if an optional
 *    asset has not been uploaded yet.
 * 3. Provide offline support with network-first page navigations and
 *    stale-while-revalidate caching for static assets and CDN libraries.
 */

const APP_CACHE = "mh-trip-form-shell-v2";
const SHARE_CACHE = "mh-shared-pdf-v1";

// Core relative app-shell paths (resolved against self.registration.scope)
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png"
];

/**
 * Install event: warms up the app shell cache. Uses Promise.allSettled so a
 * single unavailable asset never aborts Service Worker installation.
 */
self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(APP_CACHE);
        await Promise.allSettled(
          PRECACHE_URLS.map(async (assetPath) => {
            const url = new URL(assetPath, self.registration.scope).href;
            const response = await fetch(url, { cache: "no-cache" });
            if (response.ok) {
              await cache.put(url, response);
            }
          })
        );
      } catch (err) {
        // Allow installation to proceed even if initial precaching fails offline
      }
      await self.skipWaiting();
    })()
  );
});

/**
 * Activate event: cleans up outdated shell caches while preserving SHARE_CACHE
 * so any pending shared PDF is never dropped during an app update.
 */
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => key !== APP_CACHE && key !== SHARE_CACHE)
            .map((key) => caches.delete(key))
        );
      } catch (err) {
        // Ignore cleanup errors gracefully
      }
      await self.clients.claim();
    })()
  );
});

/**
 * Fetch event: intercepts Web Share Target POSTs, serves offline navigations,
 * and caches static/CDN resources using stale-while-revalidate.
 */
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  const expectedShareUrl = new URL("./share-target", self.registration.scope);

  // 1. Intercept PDFs shared from Android's Share sheet (same-origin only)
  if (
    event.request.method === "POST" &&
    url.origin === expectedShareUrl.origin &&
    url.pathname === expectedShareUrl.pathname
  ) {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const file = formData.get("pdf");

          if (file && typeof file !== "string") {
            const cache = await caches.open(SHARE_CACHE);
            const sharedUrl = new URL("./shared-trip.pdf", self.registration.scope).href;
            // Buffer the file before storing to avoid 0-byte streaming issues on mobile Chrome
            const buffer = await file.arrayBuffer();
            await cache.put(
              sharedUrl,
              new Response(buffer, {
                headers: {
                  "Content-Type": file.type || "application/pdf",
                  "X-File-Name": encodeURIComponent(file.name || "shared-trip.pdf")
                }
              })
            );
          }
        } catch (err) {
          // Open the app normally if parsing the incoming share payload fails
        }

        const redirectUrl = new URL("./index.html?shared=1", self.registration.scope).href;
        return Response.redirect(redirectUrl, 303);
      })()
    );
    return;
  }

  // 2. Skip non-GET and non-HTTP(S) requests
  if (event.request.method !== "GET" || !url.protocol.startsWith("http")) {
    return;
  }

  // 3. Network-first for page navigations so ?shared=1 and updates arrive cleanly
  const indexUrl = new URL("./index.html", self.registration.scope).href;
  if (event.request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(event.request);
          if (response.ok) {
            const copy = response.clone();
            const cache = await caches.open(APP_CACHE);
            cache.put(indexUrl, copy).catch(() => {});
          }
          return response;
        } catch (err) {
          const cache = await caches.open(APP_CACHE);
          return (
            (await cache.match(event.request, { ignoreSearch: true })) ||
            (await cache.match(indexUrl)) ||
            new Response(
              "Offline — please reconnect once to finish caching MH Crew Trip Form Builder.",
              {
                status: 503,
                headers: { "Content-Type": "text/plain; charset=utf-8" }
              }
            )
          );
        }
      })()
    );
    return;
  }

  // 4. Stale-while-revalidate for local assets and CDN libraries
  event.respondWith(
    (async () => {
      const cache = await caches.open(APP_CACHE);
      const cached = await cache.match(event.request);

      const networkFetch = fetch(event.request)
        .then((response) => {
          if (response && (response.ok || response.type === "opaque")) {
            cache.put(event.request, response.clone()).catch(() => {});
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkFetch);
        return cached;
      }

      const fresh = await networkFetch;
      if (fresh) return fresh;

      return new Response("", { status: 504, statusText: "Offline" });
    })()
  );
});
