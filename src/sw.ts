/// <reference lib="webworker" />

import { defaultCache } from "@serwist/next/worker";
import { Serwist } from "serwist";
import type { PrecacheEntry, SerwistGlobalConfig } from "serwist";

declare global {
  interface WorkerGlobalScope extends SerwistGlobalConfig {
    __SW_MANIFEST: (PrecacheEntry | string)[] | undefined;
  }
}

declare const self: ServiceWorkerGlobalScope;

/**
 * Production service worker.
 *
 * `precacheEntries` is `undefined` until the build injects the manifest, hence
 * the `?? []` — required under `exactOptionalPropertyTypes` (ADR-0008).
 */
const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST ?? [],
  skipWaiting: true,
  clientsClaim: true,
  navigationPreload: true,
  runtimeCaching: defaultCache,
});

serwist.addEventListeners();

/**
 * 0023 — Web Push: shows the notification even when the app is closed
 * (Android/desktop; iPhone when the app is installed on the home screen),
 * and opens the right screen on tap.
 */
self.addEventListener("push", (event) => {
  let data: { title?: string; body?: string; link?: string; type?: string } = {};
  try {
    data = event.data?.json() ?? {};
  } catch {
    data = { title: "VANNY", body: event.data?.text() ?? "" };
  }
  const title = data.title || "VANNY MANAGER PRO";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body ?? "",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      tag: data.type ?? "vanny",
      data: { link: data.link || "/post-auth" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const raw = (event.notification.data as { link?: string } | null)?.link || "/post-auth";
  // Same-origin paths only (never open a foreign URL from a push payload).
  const link = raw.startsWith("/") && !raw.startsWith("//") ? raw : "/post-auth";
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of all) {
        if ("focus" in c) {
          await c.focus();
          if ("navigate" in c) await (c as WindowClient).navigate(link).catch(() => undefined);
          return;
        }
      }
      await self.clients.openWindow(link);
    })(),
  );
});
