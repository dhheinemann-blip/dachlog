/* DachLog Service Worker – v1.7 (Netz zuerst mit 3s-Timeout, offline sofort aus Speicher)
 * 100 % lokal & offlinefähig für GitHub Pages.
 * Strategie:
 * - sw.js selbst: niemals abfangen
 * - Externe Domains (z. B. Google Apps Script Freischaltcode-Prüfung): niemals abfangen / niemals cachen
 * - Update-Prüfung (?dachlog_check=1): direkt vom Netz (no-store), Cache bleibt unberührt
 * - Update anwenden (?dachlog_apply=1 oder Message APPLY_UPDATE): frisch vom Netz (no-store) laden & Cache erneuern
 * - HTML / Navigation:
 *     * Offline (navigator.onLine === false): sofort aus dem Speicher (Cache) starten
 *     * Online: Netz zuerst (no-cache) mit kurzem 3-Sekunden-Timeout -> neue Version kommt nach
 *       GitHub-Upload automatisch an; bei Funkloch/Timeout sofort Fallback auf gespeicherten Stand
 * - Statische Assets (Manifest, Icon): Cache-First mit stillem Hintergrund-Abgleich
 * - Löscht beim Aktivieren ausschließlich alte dachlog-cache-* Caches (schützt andere Apps)
 */
'use strict';

const SW_VERSION = '1.7';
const CACHE_NAME = 'dachlog-cache-v1.7';
const CACHE_PREFIX = 'dachlog-cache-';
const NET_TIMEOUT_MS = 3000;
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

function fetchWithTimeout(url, options, timeoutMs) {
  const ms = Number(timeoutMs) || NET_TIMEOUT_MS;
  const opts = Object.assign({}, options || {});

  if (typeof AbortController === 'function') {
    const controller = new AbortController();
    opts.signal = controller.signal;
    const timer = setTimeout(() => {
      try {
        controller.abort();
      } catch (err) {
        // ignore abort error
      }
    }, ms);
    return fetch(url, opts).finally(() => clearTimeout(timer));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Network timeout'));
      }
    }, ms);
    fetch(url, opts).then(
      (resp) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(resp);
        }
      },
      (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    );
  });
}

async function fetchFreshHtml(cacheMode, timeoutMs) {
  const mode = cacheMode || 'no-store';
  const netResp = timeoutMs
    ? await fetchWithTimeout('./index.html', { cache: mode }, timeoutMs)
    : await fetch('./index.html', { cache: mode });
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

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.all(
      CORE_ASSETS.map(async (assetUrl) => {
        try {
          const resp = await fetchWithTimeout(assetUrl, { cache: 'no-cache' }, 5000);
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
  // Fremde Domains (inkl. Google Apps Script Code-Prüfung) immer direkt am Cache vorbei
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
        return await fetchFreshHtml('no-store', 8000);
      } catch (err) {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
      }
    })());
    return;
  }

  // 3. HTML / App-Start (Navigation): Netz zuerst mit 3s-Timeout, offline sofort aus Cache
  if (isHtmlRequest(req, url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = (await cache.match('./index.html')) || (await cache.match('./')) || (await cache.match(req));

      // Offline sofort aus dem lokalen Speicher starten (0 ms Wartezeit)
      if (self.navigator && self.navigator.onLine === false && cached) {
        return cached;
      }

      // Online: bis zu 3 Sekunden frisch vom Netz holen & Cache direkt aktualisieren
      try {
        return await fetchFreshHtml('no-cache', NET_TIMEOUT_MS);
      } catch (err) {
        // Timeout, Funkloch oder Server-Aussetzer -> sofort gespeicherten Stand nutzen
        return cached || Response.error();
      }
    })());
    return;
  }

  // 4. Statische App-Assets (manifest.json, icon-512.png): schnell aus Cache + stilles Update
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req);
    const netPromise = fetch(req, { cache: 'no-cache' })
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

  if (data.type === 'GET_VERSION') {
    const replyPort = event.ports && event.ports[0] ? event.ports[0] : null;
    if (replyPort) {
      replyPort.postMessage({ version: SW_VERSION, cacheName: CACHE_NAME });
    }
    return;
  }

  if (data.type === 'APPLY_UPDATE') {
    const replyPort = event.ports && event.ports[0] ? event.ports[0] : null;
    event.waitUntil((async () => {
      try {
        await fetchFreshHtml('no-store', 8000);
        if (replyPort) replyPort.postMessage({ ok: true, version: SW_VERSION });
      } catch (err) {
        if (replyPort) {
          replyPort.postMessage({ ok: false, error: String(err && err.message ? err.message : err) });
        }
      }
    })());
  }
});
