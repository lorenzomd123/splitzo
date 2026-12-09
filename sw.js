/* Splitzo service worker.
   It keeps a copy of the site on the phone so Splitzo opens without a connection and can be
   installed to the home screen.
   - The page and the exchange rates are always asked from the network first, so nobody is shown
     an old copy while online. If the network is down, or takes longer than a few seconds
     (a restaurant with one bar of signal), the saved copy is used instead.
   - The logo, icons and fonts are served from the saved copy and refreshed quietly in the background.
   - The receipt reader is saved the first time somebody scans. Its engine files (ocr/tess7/, about 4.5 MB)
     never change under the same address, so once saved they are never downloaded again.
   Change VERSION only when the list in SHELL changes. */
const VERSION = 'splitzo-v1';
const FONTS = 'splitzo-fonts-v1';
const READER = 'splitzo-reader-v1';
const KEEP = [VERSION, FONTS, READER];
const SHELL = [
  './',
  'logo.png',
  'rates.json',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'icons/favicon-32.png'
];
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];
const SCOPE_PATH = new URL('./', self.location).pathname;
const SLOW_MS = 4000;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(VERSION)
      .then(cache => cache.addAll(SHELL.map(url => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key.startsWith('splitzo-') && !KEEP.includes(key))
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

/* Network first. `key` is the name the copy is saved under. */
function networkFirst(event, request, key) {
  const saved = () => caches.match(key, { ignoreSearch: true });
  const fromNetwork = fetch(request).then(response => {
    if (response && response.ok) {
      const copy = response.clone();
      event.waitUntil(caches.open(VERSION).then(cache => cache.put(key, copy)).catch(() => {}));
    }
    return response;
  });
  return new Promise(resolve => {
    let done = false;
    const finish = response => { if (!done) { done = true; resolve(response); } };
    const timer = setTimeout(() => { saved().then(hit => { if (hit) finish(hit); }); }, SLOW_MS);
    fromNetwork.then(response => {
      clearTimeout(timer);
      if (response.ok || response.type === 'opaqueredirect' || response.status < 500) { finish(response); return; }
      saved().then(hit => finish(hit || response));   // the server is having a bad moment: prefer the saved copy
    }).catch(() => {
      clearTimeout(timer);
      saved().then(hit => finish(hit || Response.error()));
    });
  });
}

/* Saved copy first, refreshed in the background for next time. */
function savedFirst(event, request, cacheName) {
  return caches.open(cacheName).then(cache =>
    cache.match(request, { ignoreVary: true }).then(hit => {
      const refresh = fetch(request).then(response => {
        if (response && response.ok) cache.put(request, response.clone()).catch(() => {});
        return response;
      });
      if (hit) { event.waitUntil(refresh.catch(() => {})); return hit; }
      return refresh;
    })
  );
}

/* Saved copy if there is one, and then the network is not asked at all. For large files that never change. */
function savedForGood(event, request, cacheName) {
  return caches.open(cacheName).then(cache =>
    cache.match(request, { ignoreVary: true }).then(hit => hit || fetch(request).then(response => {
      if (response && response.ok) { const copy = response.clone(); event.waitUntil(cache.put(request, copy).catch(() => {})); }
      return response;
    }))
  );
}

/* On a first visit the fonts load before this worker is in charge, so the page sends the address
   of its font stylesheet here afterwards. The stylesheet and the font files it names for ordinary
   Latin text are then saved, ready for the next time the phone is offline. */
async function keepFonts(cssUrl) {
  const cache = await caches.open(FONTS);
  let sheet = await cache.match(cssUrl, { ignoreVary: true });
  if (!sheet) {
    sheet = await fetch(new Request(cssUrl, { mode: 'cors', credentials: 'omit' }));
    if (!sheet.ok) return;
    await cache.put(cssUrl, sheet.clone());
  }
  const blocks = (await sheet.text()).match(/@font-face\s*{[^}]*}/g) || [];
  const latin = blocks.filter(block => /U\+0000-00FF/i.test(block));
  const files = (latin.length ? latin : blocks)
    .map(block => (block.match(/url\(["']?(https:\/\/fonts\.gstatic\.com\/[^)"'\s]+)["']?\)/) || [])[1])
    .filter(Boolean);
  await Promise.all([...new Set(files)].slice(0, 12).map(async url => {
    if (await cache.match(url, { ignoreVary: true })) return;
    const response = await fetch(new Request(url, { mode: 'cors', credentials: 'omit' }));
    if (response.ok) await cache.put(url, response);
  }));
}

self.addEventListener('message', event => {
  const data = event.data || {};
  if (data.type !== 'keep-fonts' || typeof data.css !== 'string') return;
  let css;
  try { css = new URL(data.css); } catch (e) { return; }
  if (css.protocol !== 'https:' || css.hostname !== 'fonts.googleapis.com') return;
  event.waitUntil(keepFonts(css.href).catch(() => {}));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (FONT_HOSTS.includes(url.hostname)) {
    // Ask with CORS so the answer can be checked before it is saved.
    event.respondWith(savedFirst(event, new Request(request.url, { mode: 'cors', credentials: 'omit' }), FONTS));
    return;
  }
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE_PATH)) return;

  const isPage = url.pathname === SCOPE_PATH || url.pathname === SCOPE_PATH + 'index.html';
  if (request.mode === 'navigate') {
    if (isPage) event.respondWith(networkFirst(event, request, './'));
    return;                                            // any other address is left to the browser
  }
  if (url.pathname === SCOPE_PATH + 'rates.json') {
    event.respondWith(networkFirst(event, request, 'rates.json'));
    return;
  }
  if (url.pathname === SCOPE_PATH + 'sw.js') return;
  if (url.pathname.startsWith(SCOPE_PATH + 'ocr/tess7/')) {
    event.respondWith(savedForGood(event, request, READER));
    return;
  }
  if (url.pathname === SCOPE_PATH + 'ocr/splitzo-scan.js') {
    event.respondWith(networkFirst(event, request, 'ocr/splitzo-scan.js'));
    return;
  }
  event.respondWith(savedFirst(event, request, VERSION));
});
