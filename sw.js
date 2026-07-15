/* Braincrumbs satellite service worker: precache the whole app, serve it
 * cache-first so the phone works with no network at all. Data never passes
 * through here — the page's transport intercepts /api/ calls before they
 * become real requests, and OPFS is not visible to fetch.
 *
 * Bump VERSION on every deploy of the satellite bundle: activation drops the
 * old cache, so the next load runs the new code.
 */
"use strict";

var VERSION = "braincrumbs-satellite-v1";
var ASSETS = [
  "./",
  "./transport.js",
  "./storage-opfs.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(VERSION).then(function (cache) {
      return cache.addAll(ASSETS);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(names.filter(function (name) {
        return name !== VERSION;
      }).map(function (name) {
        return caches.delete(name);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener("fetch", function (event) {
  if (event.request.method !== "GET") return;
  var url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(event.request.mode === "navigate" ? "./" : event.request)
      .then(function (hit) {
        return hit || fetch(event.request);
      })
  );
});
