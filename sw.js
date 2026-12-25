// Keeps the app opening without a signal. New files win whenever the phone is
// online, so an update never stays hidden behind an old copy.
const CACHE = "expenses-v4";
const SHELL = ["./", "./app.js", "./manifest.json", "./icon-192.png", "./icon-512.png"];
const WAIT_MS = 4000;

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      // Other sites under the same github.io address share this list.
      .then(keys => Promise.all(keys.filter(k => k.startsWith("expenses-") && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  // Leave requests to Google, and anything else outside the app, alone.
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(networkFirst(e, req));
});

async function networkFirst(e, req) {
  const key = req.mode === "navigate" ? "./" : req;
  const fromNetwork = fetch(req).then(async res => {
    if (res.ok && !res.redirected) {
      const copy = res.clone();
      await (await caches.open(CACHE)).put(key, copy);
    }
    return res;
  });
  e.waitUntil(fromNetwork.catch(() => {}));

  const cached = await caches.match(key);
  if (!cached) return fromNetwork;
  const timeout = new Promise(resolve => setTimeout(resolve, WAIT_MS, cached));
  return Promise.race([fromNetwork.catch(() => cached), timeout]);
}
