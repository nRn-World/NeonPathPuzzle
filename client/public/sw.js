/* Neon Path Puzzle service worker: offline shell + runtime asset cache.
 *
 * Strategies:
 *  - navigations: network first, cached index.html as the offline fallback
 *  - /assets/* and font files: cache first, because the filenames are content hashed
 *  - everything else (manifest, icons, sw itself): stale-while-revalidate, so a
 *    new release replaces a stale file on the next visit instead of never
 *
 * The fonts are emitted under /assets with hashed names, so they cannot be
 * listed here. Install reads the built stylesheets and precaches every woff file
 * they reference, which keeps a cold offline start in the intended typography.
 *
 * Bump CACHE_NAME whenever the caching rules change.
 */
const CACHE_NAME = "neon-path-v3";
const SHELL_URL = new URL("./index.html", self.registration.scope).href;
const SCOPE_URL = new URL("./", self.registration.scope).href;
const CORE_ASSETS = [SCOPE_URL, SHELL_URL, "./manifest.json", "./favicon.png", "./icon-512.png"];
const FONT_URL = /url\(\s*(['"]?)([^'")]+\.(?:woff2?|ttf|otf))\1\s*\)/gi;
const FONT_FILE = /\.(?:woff2?|ttf|otf)$/i;

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(CORE_ASSETS).then(() => precacheFonts(cache)))
      .then(() => self.skipWaiting()),
  );
});

/**
 * Best effort: discover the hashed font files from the built CSS and cache them
 * during install, before the first page is controlled. Any failure is ignored;
 * the shell and the runtime cache still work without it.
 */
async function precacheFonts(cache) {
  try {
    const shell = await fetch(SHELL_URL, { cache: "no-store" });
    if (!shell.ok) return;
    const html = await shell.text();
    const styles = [...html.matchAll(/<link[^>]+rel=["']stylesheet["'][^>]*>/gi)]
      .map(tag => /href=["']([^"']+)["']/i.exec(tag[0]))
      .filter(Boolean)
      .map(match => new URL(match[1], SHELL_URL));
    const fonts = new Set();
    // Inline styles (if Vite ever inlines the CSS) are covered too.
    for (const match of html.matchAll(FONT_URL)) fonts.add(new URL(match[2], SHELL_URL).href);
    for (const cssUrl of styles) {
      if (cssUrl.origin !== self.location.origin) continue;
      const css = await fetch(cssUrl, { cache: "no-store" });
      if (!css.ok) continue;
      for (const match of (await css.text()).matchAll(FONT_URL)) {
        fonts.add(new URL(match[2], cssUrl).href);
      }
    }
    await Promise.all([...fonts].map(url => cache.add(url).catch(() => {})));
  } catch {
    // Fonts are an enhancement; never block or fail the install on them.
  }
}

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

async function cacheShell(cache, request, response) {
  if (!response || !response.ok) return;
  await cache.put(request, response.clone());
  // Every navigation can reuse the same offline shell.
  await cache.put(SHELL_URL, response.clone());
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    await cacheShell(cache, request, response);
    return response;
  } catch {
    return (await cache.match(request)) || (await cache.match(SHELL_URL)) || Response.error();
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch {
    return Response.error();
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const refresh = fetch(request)
    .then(response => {
      if (response.ok) void cache.put(request, response.clone());
      return response;
    })
    .catch(() => cached || Response.error());
  return cached || refresh;
}

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request));
    return;
  }

  // Content-hashed build output and fonts never change under the same name.
  if (url.pathname.includes("/assets/") || FONT_FILE.test(url.pathname)) {
    event.respondWith(cacheFirst(request));
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});
