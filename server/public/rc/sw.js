// 코단스 원격 제어 — 응답 대기 알림을 받는 서비스 워커. 알림에는 세션 제목·대화 내용을 넣지 않는다 (2026-12-10)

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  event.waitUntil(
    self.registration.showNotification("코단스", {
      body: "응답을 기다리는 세션이 있습니다",
      icon: "/rc/icon-192.png",
      badge: "/rc/icon-192.png",
      tag: "codhans-waiting",
      renotify: true,
    }),
  );
});

// 알림을 누르면 열려 있는 원격 화면으로 가고, 없으면 새로 연다
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).pathname.startsWith("/rc"));
      if (open) {
        open.postMessage({ t: "open-waiting" });
        return open.focus();
      }
      return self.clients.openWindow("/rc/#waiting");
    })(),
  );
});
