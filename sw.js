/* DachLog Service Worker – v1.4 (Offline-First + sicheres 1-Klick-Update)
 * 100 % lokal & offlinefähig für GitHub Pages.
 * Strategie:
 * - sw.js selbst: niemals abfangen
 * - Update-Prüfung (?dachlog_check=1): direkt vom Netz (no-store), Cache bleibt unberührt
 * - Update anwenden (?dachlog_apply=1 oder Message APPLY_UPDATE): frisch vom Netz (no-store) laden & Cache erneuern
 * - HTML / Navigation:
 *     * Wenn die gespeicherte App die v1.4-Update-Kachel kennt (dachlog-update-ui):
 *       Cache-First (sofortiger Start offline & online, neue Version erst per Update-Kachel laden)
 *     * Solange noch eine ältere Version (<= v1.3) im Cache liegt:
 *       Network-First (no-cache), damit das einmalige Upgrade auf v1.4 automatisch ankommt
 * - Statische Assets (Manifest, Icon): Cache-First mit stillem Hintergrund-Abgleich
 * - Löscht beim Aktivieren ausschließlich alte dachlog-cache-* Caches (schützt andere Apps)
 */
'use strict';

const CACHE_NAME = 'dachlog-cache-v1.4';
const CACHE_PREFIX = 'dachlog-cache-';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon-512.png'
];

function isHtmlRequest(req, url) {
  if (req.mode === 'navigate') return true;
  if (url.pathname.endsWith('/') || url.pathname.endsWith('.html')) return true;
  const accept = req.headers.get('accept') || '';
  return accept.includes('text/html');
}

async function fetchFreshHtml() {
  const freshReq = new Request('./index.html', { cache: 'no-store' });
  const netResp = await fetch(freshReq);
  if (!netResp || !netResp.ok) {
    throw new Error('HTTP ' + (netResp ? netResp.status : 'offline'));
  }
  const cache = await caches.open(CACHE_NAME);
  await Promise.all([
    cache.put('./index.html', netResp.clone()),
    cache.put('./', netResp.clone())
  ]);
  return netResp;
}

async function hasInteractiveUpdateUi(cachedResponse) {
  if (!cachedResponse) return false;
  try {
    const html = await cachedResponse.clone().text();
    return html.indexOf('name="dachlog-update-ui"') !== -1;
  } catch (err) {
    return false;
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(
      CORE_ASSETS.map(async (assetUrl) => {
        try {
          const resp = await fetch(new Request(assetUrl, { cache: 'no-cache' }));
          if (resp && resp.ok) {
            await cache.put(assetUrl, resp);
          }
        } catch (err) {
          // Offline-Installation oder einzelnes Asset nicht erreichbar -> ignorieren
        }
      })
    );
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map((key) => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Service Worker selbst niemals aus dem Cache bedienen
  if (url.pathname.endsWith('/sw.js')) return;

  // 1. Stiller Update-Check der App: immer direkt vom Server, Cache niemals überschreiben
  if (url.searchParams.has('dachlog_check')) {
    event.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }

  // 2. Gezieltes Update-Anwenden per URL-Fallback (?dachlog_apply=1)
  if (url.searchParams.has('dachlog_apply')) {
    event.respondWith((async () => {
      try {
        return await fetchFreshHtml();
      } catch (err) {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
      }
    })());
    return;
  }

  // 3. HTML / App-Start (Navigation)
  if (isHtmlRequest(req, url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = (await cache.match('./index.html')) || (await cache.match('./')) || (await cache.match(req));

      // Wenn bereits eine Version mit Update-Kachel (>= v1.4) im Cache liegt:
      // Sofort aus dem Cache starten -> Update-Kachel fragt sicher vor dem Wechsel!
      if (cached && await hasInteractiveUpdateUi(cached)) {
        return cached;
      }

      // Erstbesuch oder ältere Version (<= v1.3): frisch vom Netz laden, offline Cache nutzen
      try {
        const netResp = await fetch(new Request(req.url, { cache: 'no-cache' }));
        if (netResp && netResp.ok) {
          cache.put('./index.html', netResp.clone()).catch(() => {});
          cache.put('./', netResp.clone()).catch(() => {});
        }
        return netResp;
      } catch (err) {
        return cached || Response.error();
      }
    })());
    return;
  }

  // 4. Statische App-Assets (manifest.json, icon-512.png): schnell aus Cache + stilles Update
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    const netPromise = fetch(req)
      .then((netResp) => {
        if (netResp && netResp.ok) {
          cache.put(req, netResp.clone()).catch(() => {});
        }
        return netResp;
      })
      .catch(() => null);

    if (cached) {
      event.waitUntil(netPromise);
      return cached;
    }
    const netResp = await netPromise;
    return netResp || Response.error();
  })());
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  if (data.type === 'APPLY_UPDATE') {
    const replyPort = event.ports && event.ports[0] ? event.ports[0] : null;
    event.waitUntil((async () => {
      try {
        await fetchFreshHtml();
        if (replyPort) replyPort.postMessage({ ok: true });
      } catch (err) {
        if (replyPort) {
          replyPort.postMessage({ ok: false, error: String(err && err.message ? err.message : err) });
        }
      }
    })());
  }
});
