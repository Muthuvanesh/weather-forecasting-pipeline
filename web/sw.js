const SHELL_CACHE = "wx-shell-v1";
const DATA_CACHE = "wx-data-v1";

const SHELL_ASSETS = [
    "./",
    "./index.html",
    "./styles.css",
    "./app.js",
    "./weather-core.js",
    "./sample.csv",
    "./history-seed.json",
    "./manifest.webmanifest",
    "./icons/icon.svg",
    "./icons/icon-192.png",
    "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
    event.waitUntil(
        caches
            .open(SHELL_CACHE)
            .then((cache) => cache.addAll(SHELL_ASSETS))
            .then(() => self.skipWaiting()),
    );
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches
            .keys()
            .then((keys) =>
                Promise.all(
                    keys
                        .filter((key) => key !== SHELL_CACHE && key !== DATA_CACHE)
                        .map((key) => caches.delete(key)),
                ),
            )
            .then(() => self.clients.claim()),
    );
});

async function networkFirst(request, cacheName) {
    const cache = await caches.open(cacheName);
    try {
        const response = await fetch(request);
        if (response && response.ok) {
            cache.put(request, response.clone());
        }
        return response;
    } catch {
        const cached = await cache.match(request);
        if (cached) {
            return cached;
        }
        if (request.mode === "navigate") {
            const fallback = await caches.match("./index.html");
            if (fallback) {
                return fallback;
            }
        }
        return new Response(
            JSON.stringify({
                error: true,
                reason: "You appear to be offline and no cached response is available.",
            }),
            {
                status: 503,
                headers: { "Content-Type": "application/json" },
            },
        );
    }
}

self.addEventListener("fetch", (event) => {
    const { request } = event;
    if (request.method !== "GET") {
        return;
    }
    const url = new URL(request.url);
    if (url.origin === self.location.origin) {
        event.respondWith(networkFirst(request, SHELL_CACHE));
        return;
    }
    if (url.hostname === "api.open-meteo.com") {
        event.respondWith(networkFirst(request, DATA_CACHE));
    }
});
