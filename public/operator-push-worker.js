"use strict";

const operatorPushWorker = self;

function genericNotification() {
  const german = String(operatorPushWorker.navigator.language || "")
    .toLowerCase()
    .startsWith("de");
  return german
    ? {
        title: "PostAIngang",
        body: "Öffne PostAIngang, um deine Benachrichtigungen zu prüfen.",
      }
    : {
        title: "PostAIngang",
        body: "Open PostAIngang to check your notifications.",
      };
}

operatorPushWorker.addEventListener("push", (event) => {
  // The encrypted payload is deliberately opaque. It never contains or selects ticket data.
  const message = genericNotification();
  event.waitUntil(
    operatorPushWorker.registration.showNotification(message.title, {
      body: message.body,
      tag: "aidesk-notification-wakeup",
      data: { path: "/" },
    }),
  );
});

operatorPushWorker.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const deskUrl = new URL("/", operatorPushWorker.location.origin).href;
      const clients = await operatorPushWorker.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of clients) {
        if (new URL(client.url).origin !== operatorPushWorker.location.origin) continue;
        try {
          if (typeof client.navigate === "function") await client.navigate(deskUrl);
          await client.focus();
          return;
        } catch {
          // A closing or unavailable tab should not prevent opening the desk elsewhere.
        }
      }
      await operatorPushWorker.clients.openWindow(deskUrl);
    })(),
  );
});
