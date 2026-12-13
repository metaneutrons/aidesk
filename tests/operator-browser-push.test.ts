import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { discoveredWebPushKey } from "../src/components/operator-browser-push";

const workerSource = readFileSync("public/operator-push-worker.js", "utf8");
interface TestWorkerEvent {
  data?: unknown;
  notification?: { close: () => void };
  waitUntil: (promise: Promise<unknown>) => void;
}

describe("browser Web Push discovery", () => {
  it("accepts a complete enabled capability response", () => {
    const publicKey = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
    expect(
      discoveredWebPushKey({
        features: { webPush: true },
        webPushPublicKey: publicKey,
      }),
    ).toBe(publicKey);
  });

  it("fails closed for disabled, malformed, or partial capability responses", () => {
    expect(
      discoveredWebPushKey({ features: { webPush: false }, webPushPublicKey: null }),
    ).toBeNull();
    expect(discoveredWebPushKey({ features: { webPush: true } })).toBeNull();
    expect(
      discoveredWebPushKey({ features: { webPush: true }, webPushPublicKey: "not a key" }),
    ).toBeNull();
    expect(
      discoveredWebPushKey({ features: { webPush: true }, webPushPublicKey: "AQ" }),
    ).toBeNull();
  });
});

describe("browser Web Push worker", () => {
  it("shows a generic localized notification without reading the payload", async () => {
    const handlers = new Map<string, (event: TestWorkerEvent) => void>();
    const notices: { title: string; options: NotificationOptions }[] = [];
    const worker = {
      navigator: { language: "de-DE" },
      location: { origin: "https://desk.example.test" },
      addEventListener: (type: string, handler: (event: TestWorkerEvent) => void) =>
        handlers.set(type, handler),
      registration: {
        showNotification: (title: string, options: NotificationOptions) => {
          notices.push({ title, options });
          return Promise.resolve();
        },
      },
      clients: {
        matchAll: () => Promise.resolve([]),
        openWindow: () => Promise.resolve(undefined),
      },
    };
    runInNewContext(workerSource, { self: worker, URL });

    let completion: Promise<unknown> | undefined;
    const event = {
      waitUntil: (promise: Promise<unknown>) => {
        completion = promise;
      },
    };
    Object.defineProperty(event, "data", {
      get() {
        throw new Error("The worker must not inspect push payloads");
      },
    });
    handlers.get("push")?.(event);
    await completion;

    expect(notices).toEqual([
      {
        title: "PostAIngang",
        options: {
          body: "Öffne PostAIngang, um deine Benachrichtigungen zu prüfen.",
          tag: "aidesk-notification-wakeup",
          data: { path: "/" },
        },
      },
    ]);
  });

  it("focuses an existing same-origin desk and opens the desk when none is available", async () => {
    const handlers = new Map<string, (event: TestWorkerEvent) => void>();
    const actions: string[] = [];
    const deskClient = {
      url: "https://desk.example.test/login",
      navigate: (url: string) => Promise.resolve(actions.push(`navigate:${url}`)),
      focus: () => Promise.resolve(actions.push("focus")),
    };
    const worker = {
      navigator: { language: "en-US" },
      location: { origin: "https://desk.example.test" },
      addEventListener: (type: string, handler: (event: TestWorkerEvent) => void) =>
        handlers.set(type, handler),
      registration: { showNotification: () => Promise.resolve(undefined) },
      clients: {
        matchAll: () =>
          Promise.resolve([
            {
              url: "https://other.example.test/",
              focus: () => Promise.resolve(actions.push("wrong-focus")),
            },
            deskClient,
          ]),
        openWindow: (url: string) => Promise.resolve(actions.push(`open:${url}`)),
      },
    };
    runInNewContext(workerSource, { self: worker, URL });

    let completion: Promise<unknown> | undefined;
    const event = {
      notification: { close: () => actions.push("close") },
      waitUntil: (promise: Promise<unknown>) => {
        completion = promise;
      },
    };
    handlers.get("notificationclick")?.(event);
    await completion;

    expect(actions).toEqual(["close", "navigate:https://desk.example.test/", "focus"]);
  });

  it("opens the desk when no same-origin window is available", async () => {
    const handlers = new Map<string, (event: TestWorkerEvent) => void>();
    let opened = "";
    const worker = {
      navigator: { language: "en-US" },
      location: { origin: "https://desk.example.test" },
      addEventListener: (type: string, handler: (event: TestWorkerEvent) => void) =>
        handlers.set(type, handler),
      registration: { showNotification: () => Promise.resolve(undefined) },
      clients: {
        matchAll: () => Promise.resolve([]),
        openWindow: (url: string) => {
          opened = url;
          return Promise.resolve();
        },
      },
    };
    runInNewContext(workerSource, { self: worker, URL });

    let completion: Promise<unknown> | undefined;
    handlers.get("notificationclick")?.({
      notification: { close: () => undefined },
      waitUntil: (promise: Promise<unknown>) => {
        completion = promise;
      },
    });
    await completion;
    expect(opened).toBe("https://desk.example.test/");
  });
});
