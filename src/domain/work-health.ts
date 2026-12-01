import { z } from "zod";
// The state of the work of the installation that needs a person: jobs that hang, wait too long, failed for good or
// may have been sent without the system knowing, customer mail that came in and was not turned into a ticket,
// replies that did not go out, and connections that fail. The counts are per project; the incidents group the
// failures of one kind and cause, so that a hundred failed webhook deliveries to one address are one incident with
// the ids of a few jobs, which name the same work as the `jobId` of the log lines.

// A job that waits longer than attentionMinutes past the time it was due counts as backlog, and so does customer mail
// that has not been processed in that time; after urgentMinutes it is urgent. A dispatch that may have reached the
// provider is urgent at once, and so is a connection whose sign-in failed (see urgentConnectionCode).
export const attentionMinutes = 5;
export const urgentMinutes = 15;
export const healthLevels = ["ok", "attention", "urgent"] as const;
// A connection that failed with one of these codes does not recover until a person changes its credentials. The time
// a connection has been failing is not kept (the code of its last attempt is), so the first such failure is urgent.
export const urgentConnectionCode = /auth|login|credential|password|unauthori[sz]ed|forbidden/i;
// Jobs whose handoff may have reached the provider. Run again, they may deliver a second time.
export const dispatchJobTypes = ["mail.send", "mail.test", "notify.mail"] as const;
export const uncertainCodes = [
  "expired_dispatch_lease",
  "transport_acceptance_unknown",
  "dispatch_lease_lost",
] as const;
// A managed agent's run is resumed from the ticket, where its state is; it is not resumed from here.
export const notResumableJobTypes = ["agent.run"] as const;

const count = z.number().int().min(0);
export const incidentKinds = ["stuck", "review", "uncertain"] as const;
export const workIncident = z.object({
  kind: z.enum(incidentKinds),
  type: z.string(),
  code: z.string().nullable(),
  count,
  firstAt: z.iso.datetime(),
  lastAt: z.iso.datetime(),
  // Up to five of the jobs, oldest first: the correlation with the log, and what a person resumes.
  jobIds: z.array(z.uuid()).max(5),
  resumable: z.boolean(),
});
export const workConnection = z.object({
  id: z.uuid(),
  name: z.string(),
  kind: z.string(),
  code: z.string().nullable(),
  since: z.iso.datetime(),
});
export const projectWork = z.object({
  projectId: z.uuid(),
  name: z.string(),
  counts: z.object({
    // Running, but the lease ran out: the process that held it is gone, the next pass takes it back.
    stuck: count,
    // Due for longer than attentionMinutes and not taken.
    backlog: count,
    // Failed for good, waiting for a person.
    review: count,
    // Of those, dispatches that may have reached the provider.
    uncertain: count,
    // Customer mail that came in and is not a ticket yet: waiting longer than attentionMinutes, or held for review.
    unprocessedMail: count,
    // Replies to customers that did not go out.
    failedReplies: count,
    // Connections that failed the last time they were used.
    failingConnections: count,
  }),
  oldestBacklogSeconds: z.number().int().min(0).nullable(),
  oldestUnprocessedMailSeconds: z.number().int().min(0).nullable(),
  level: z.enum(healthLevels),
  incidents: z.array(workIncident),
  failingConnections: z.array(workConnection),
});
export const workHealth = z.object({
  checkedAt: z.iso.datetime(),
  // The highest level of the projects, and attention while the installation is isolated or outgoing mail is paused:
  // the installation is reachable, but not everything that came in or should go out was handled.
  status: z.enum(healthLevels),
  // ISOLATED of the environment, and the switch of the workspace that holds outgoing mail.
  isolated: z.boolean(),
  outgoingPaused: z.boolean(),
  projects: z.array(projectWork),
});
export const jobResumeInput = z
  .object({
    // Required for a dispatch that may have reached the provider: the person accepts that it may arrive twice.
    acceptDuplicate: z.boolean().optional(),
  })
  .strict();
export const jobResumeResult = z.object({
  id: z.uuid(),
  type: z.string(),
  status: z.literal("queued"),
});
