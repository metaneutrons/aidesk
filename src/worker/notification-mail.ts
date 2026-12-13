import { resolveLocale, supportedLocale } from "../domain/locale";
import { messagesFor } from "../i18n/catalogs";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { notificationKinds, preferenceDefaults } from "../domain/notifications";
import { notificationMailMarkdown, notificationMailSubject } from "../domain/notification-mail";
import { ticketUrl } from "../domain/navigation";
import { workspaceControls } from "../server/controls";
import { db } from "../server/db";
import { connections, notificationPreferences, projects, tickets, user } from "../server/db/schema";
import { activeEmailDesign } from "../server/email-design";
import { renderProjectEmail } from "../server/render-project-email";
import { env } from "../server/env";
import { actionsOf } from "../server/grants";
import { claimJob } from "./claim";
import { deliver } from "./transport";
// The job that sends the mail of one notification to one operator, through the outgoing connection of the project. The
// checks are made again here, because the job may wait: the person may have left or lost the right to read, switched
// the mail off, the ticket may be gone, and the project may have paused its mail or changed its connection. A mail that
// is no longer wanted is not sent (a notification that comes late is worse than none), and the job ends as skipped.
// A failure of the transport is tried again after a pause, and after the last try the job goes to review.
const payload = z.object({
  userId: z.string(),
  kind: z.enum(notificationKinds),
  ticketId: z.uuid(),
});
const leaseMs = 2 * 60 * 1000;
export async function runNotificationMail(scope?: { projectId: string }): Promise<boolean> {
  const claimed = await claimJob("notify.mail", leaseMs, scope);
  if (!claimed) return false;
  const { job, finish, retry, deferForArchive, beginHandoff } = claimed;
  // The job ends as skipped, and the function answers that it did work.
  const skipped = async (reason: string): Promise<true> => {
    await finish(
      { status: "succeeded", leaseUntil: null, updatedAt: new Date() },
      `skipped:${reason}`,
    );
    return true;
  };
  const delivery: { outcome: string } = { outcome: "preparation_failed" };
  try {
    const wanted = payload.parse(job.payload);
    const [project] = await db().select().from(projects).where(eq(projects.id, job.projectId));
    const connectionId =
      typeof project?.settings.outboundConnectionId === "string"
        ? project.settings.outboundConnectionId
        : null;
    if (!project || !connectionId) return await skipped("no_outbound");
    if (project.settings.pauseOutgoing === true || (await workspaceControls()).pauseOutgoing)
      return await skipped("paused");
    const [connection] = await db()
      .select()
      .from(connections)
      .where(
        and(
          eq(connections.id, connectionId),
          eq(connections.projectId, project.id),
          eq(connections.direction, "outbound"),
        ),
      );
    if (connection?.status !== "ready") return await skipped("not_ready");
    const [operator] = await db().select().from(user).where(eq(user.id, wanted.userId));
    if (!operator?.active || !operator.email) return await skipped("operator");
    if (!(await actionsOf(operator.id, project.id))?.includes("ticket.read"))
      return await skipped("no_rights");
    const [choice] = await db()
      .select()
      .from(notificationPreferences)
      .where(
        and(
          eq(notificationPreferences.userId, operator.id),
          eq(notificationPreferences.kind, wanted.kind),
        ),
      );
    if (!(choice?.mail ?? preferenceDefaults.mail)) return await skipped("switched_off");
    const [ticket] = await db()
      .select({ id: tickets.id, number: tickets.number, subject: tickets.subject })
      .from(tickets)
      .where(
        and(
          eq(tickets.id, wanted.ticketId),
          eq(tickets.projectId, project.id),
          isNull(tickets.trashedAt),
        ),
      );
    if (!ticket) return await skipped("ticket");
    const language = supportedLocale(operator.locale) ?? resolveLocale(project.defaultLanguage);
    const labels = await messagesFor(language);
    const values = {
      project: project.name,
      number: ticket.number,
      subject: ticket.subject,
      url: new URL(ticketUrl(ticket.id), env().APP_URL).toString(),
    };
    const design = await activeEmailDesign(project.id, project.settings);
    const content = await renderProjectEmail({
      projectId: project.id,
      project: project.name,
      markdown: notificationMailMarkdown(labels, wanted.kind, values),
      language,
      color: project.color,
      fallbackLanguage: project.defaultLanguage,
      ...(design ? { design: design.config } : {}),
    });
    await deliver({
      jobId: job.id,
      project,
      connection,
      localId: job.id,
      to: operator.email,
      subject: notificationMailSubject(labels, wanted.kind, values),
      thread: {},
      content,
      ticketId: ticket.id,
      automatic: true,
      beginHandoff,
      report: (reported) => {
        delivery.outcome = reported;
      },
    });
    await finish({ status: "succeeded", leaseUntil: null, updatedAt: new Date() }, "sent");
  } catch (error) {
    if (error instanceof Error && error.message === "project_archived_before_handoff") {
      await deferForArchive();
      return true;
    }
    if (error instanceof Error && error.message === "notification_ticket_unavailable")
      return await skipped("ticket");
    if (error instanceof z.ZodError) await skipped("payload");
    else if (delivery.outcome === "transport_acceptance_unknown")
      await finish(
        {
          status: "review",
          leaseUntil: null,
          lastErrorCode: delivery.outcome,
          updatedAt: new Date(),
        },
        "review",
      );
    else
      await retry(
        delivery.outcome === "transport_rejected" ? delivery.outcome : "preparation_failed",
      );
  }
  return true;
}
