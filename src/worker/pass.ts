import { pollMailboxes, runDemoMail, runIngest, runNext, runTestSend } from "./jobs";
import { runExtractions } from "./extract";
import { runAgents } from "./agent-runs";
import { runImageReadings } from "./read-images";
import { runWebhooks } from "./webhooks";
import { runNotificationMail } from "./notification-mail";
import { runTranslations } from "./translate";
import { scanAutoResolve } from "../server/auto-resolve";
import { scanRetention } from "../server/retention";
import { scanTrash } from "../server/trash";
import { pruneNotifications } from "../server/notifications";
import { scanResponseClock } from "../server/response-clock";
import { reconcileIssues } from "../server/issues";
import { claimSlot } from "../server/schedule";
import { exportErasureJournal } from "../server/erasure-journal";
import { isolated } from "../server/env";
import { scanMailjetStatus } from "../server/mailjet-status";
// The work of the worker, in passes that end: one pass looks at the clock, polls the mailboxes and
// takes the next job of each kind once. The same pass serves the worker of the Docker stack, which
// repeats it without end, and a platform that runs a function for a limited time and calls it from
// a schedule (`/api/worker/tick`), which repeats it until nothing is left or the time is up. A job
// is claimed under a lease, so a pass that is cut off leaves its job to the next one.
// The response clock is looked at about every half minute and the issues every five minutes; the
// limits they watch are counted in hours and days. Each limit holds across processes (`claimSlot`), so
// a platform that starts a new process for each call does not look more often than a long-lived worker.
let nextClockScan = 0;
let nextIssueRefresh = 0;
let nextAutoResolve = 0;
let nextRetention = 0;
let nextMailjetStatus = 0;
// A pass that takes long holds back every job that waits for the next one (a test mail, a webhook, a reply), so the pass
// says where the time went when it took five seconds or more: the stages that took a quarter of a second or more.
export const slowPassMs = 5_000;
export function slowStages(stages: Record<string, number>, ceiling = slowPassMs) {
  const total = Object.values(stages).reduce((sum, ms) => sum + ms, 0);
  if (total < ceiling) return null;
  return {
    event: "worker.pass_slow",
    ms: total,
    stages: Object.fromEntries(Object.entries(stages).filter(([, ms]) => ms >= 250)),
  };
}
// The stages of a pass that take jobs, in order, and whether they reach outside the installation: a mail server, a
// webhook, a push service, a mailbox or a model (the ingest reads with a model when the project uses one, and moves
// junk in the mailbox). Those are left out while ISOLATED is set (see env.ts); their jobs wait, untouched.
const stages = [
  ["ingest", runIngest, true],
  ["replies", runNext, true],
  ["testMail", runTestSend, true],
  ["webhooks", runWebhooks, true],
  ["notificationMail", runNotificationMail, true],
  ["extractions", runExtractions, false],
  ["imageReadings", runImageReadings, true],
  ["agents", runAgents, true],
  ["translations", runTranslations, true],
] as const satisfies readonly (readonly [string, () => Promise<boolean>, boolean])[];
export function passStages(isolated: boolean) {
  return stages
    .filter(([, , outside]) => !isolated || !outside)
    .map(([name, run]) => [name, run] as const);
}
let isolationReported = false;
export async function runPass(): Promise<boolean> {
  const spent: Record<string, number> = {};
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const at = Date.now();
    try {
      return await run();
    } finally {
      spent[name] = Date.now() - at;
    }
  };
  const alone = isolated();
  if (alone && !isolationReported) {
    isolationReported = true;
    console.log(JSON.stringify({ event: "worker.isolated" }));
  }
  if (Date.now() >= nextClockScan) {
    nextClockScan = Date.now() + 30_000;
    if (await claimSlot("clock", 30_000)) await timed("clock", scanResponseClock);
  }
  // The issues are read from GitHub and the status of mail from Mailjet: neither while isolated.
  if (!alone && Date.now() >= nextIssueRefresh) {
    nextIssueRefresh = Date.now() + 5 * 60_000;
    if (await claimSlot("issues", 5 * 60_000)) await timed("issues", reconcileIssues);
  }
  // The reminders and the automatic resolve are counted in days, so every five minutes is often enough.
  if (Date.now() >= nextAutoResolve) {
    nextAutoResolve = Date.now() + 5 * 60_000;
    if (await claimSlot("autoResolve", 5 * 60_000)) await timed("autoResolve", scanAutoResolve);
  }
  // What a retention period has made due is removed in steps; a quarter of an hour between passes is enough.
  if (Date.now() >= nextRetention) {
    nextRetention = Date.now() + 15 * 60_000;
    if (await claimSlot("retention", 15 * 60_000))
      await timed("retention", async () => {
        await scanRetention();
        await scanTrash();
        await pruneNotifications();
      });
  }
  // The status of replies that went out through Mailjet: a check is due a minute after the send and then at
  // growing distances, so every two minutes is often enough.
  if (!alone && Date.now() >= nextMailjetStatus) {
    nextMailjetStatus = Date.now() + 2 * 60_000;
    if (await claimSlot("mailjetStatus", 2 * 60_000))
      await timed("mailjetStatus", async () => {
        try {
          await scanMailjetStatus();
        } catch {
          console.log(JSON.stringify({ event: "mailjet.status_failed" }));
        }
      });
  }
  // The entries of the erasure journal leave the database as soon as they can (see erasure-journal.ts); they go to
  // the storage of the installation, so they are copied while it is isolated as well.
  await timed("erasureJournal", async () => {
    try {
      await exportErasureJournal();
    } catch {
      console.log(JSON.stringify({ event: "erasure.journal_export_failed" }));
    }
  });
  if (!alone) await timed("mailboxes", pollMailboxes);
  const done: boolean[] = [];
  if (alone) done.push(await timed("demoMail", runDemoMail));
  for (const [name, run] of passStages(alone)) done.push(await timed(name, () => run()));
  const slow = slowStages(spent);
  if (slow) console.log(JSON.stringify(slow));
  return done.some(Boolean);
}
// Passes until one finds nothing to do or the time is up; the time is checked between passes, so
// a pass that has started is finished.
export async function runBounded(
  budgetMs: number,
  pass: () => Promise<boolean> = runPass,
  now: () => number = Date.now,
): Promise<{ passes: number; idle: boolean }> {
  const end = now() + budgetMs;
  let passes = 0;
  for (;;) {
    const worked = await pass();
    passes += 1;
    if (!worked) return { passes, idle: true };
    if (now() >= end) return { passes, idle: false };
  }
}
