import { z } from "zod";
// The state of the work of the installation that needs a person: jobs that hang, wait too long, failed for good or
// may have been sent without the system knowing, customer mail that came in and was not turned into a ticket,
// replies that did not go out, and connections that fail. The counts are per project; the incidents group the
// failures of one kind and cause, so that a hundred failed webhook deliveries to one address are one incident with
// the ids of a few jobs, which name the same work as the `jobId` of the log lines.

// A job that waits longer than this past the time it was due counts as backlog, and so does customer mail that has
// not been processed in this time.
export const backlogMinutes = 15;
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
    // Due for longer than backlogMinutes and not taken.
    backlog: count,
    // Failed for good, waiting for a person.
    review: count,
    // Of those, dispatches that may have reached the provider.
    uncertain: count,
    // Customer mail that came in and is not a ticket yet: waiting longer than backlogMinutes, or held for review.
    unprocessedMail: count,
    // Replies to customers that did not go out.
    failedReplies: count,
    // Connections that failed the last time they were used.
    failingConnections: count,
  }),
  oldestBacklogSeconds: z.number().int().min(0).nullable(),
  incidents: z.array(workIncident),
  failingConnections: z.array(workConnection),
});
export const workHealth = z.object({
  checkedAt: z.iso.datetime(),
  // attention when anything above is not zero: the installation is reachable, but not everything that came in or
  // should go out was handled.
  status: z.enum(["ok", "attention"]),
  // DELIVERY_PAUSED of the environment, and the switch of the workspace that holds outgoing mail.
  deliveryPaused: z.boolean(),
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
