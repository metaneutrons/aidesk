import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { NextIntlClientProvider } from "next-intl";
import { identify } from "../server/principal";
import { ticketAttention } from "../server/desk-attention";
import { getOverview, listProjects, operatorInfo } from "../server/operations";
import { listOutboundProjects } from "../server/outbound-mail";
import { listNotifications } from "../server/notifications";
import { listViews } from "../server/views";
import { TimeZone } from "../components/time-zone";
import { operatorWorkspaceEnabled } from "../server/env";
import { DomainError } from "../server/errors";
import { effectiveLocale } from "../domain/locale";
import { outboundMailActions } from "../domain/outbound-mail";
import { allowedProjectIds, permits } from "../domain/permissions";
import { Desk } from "../components/desk";
import english from "../i18n/en.json";
import german from "../i18n/de.json";
export const dynamic = "force-dynamic";
export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ ticket?: string; limit?: string; settings?: string; project?: string }>;
}) {
  const parameters = await searchParams;
  const requestHeaders = new Headers(await headers());
  let principal;
  try {
    principal = await identify(requestHeaders);
  } catch (error) {
    if (error instanceof DomainError && error.code === "unauthenticated")
      redirect(
        `/login${parameters.ticket ? `?next=${encodeURIComponent(`/?ticket=${parameters.ticket}`)}` : ""}`,
      );
    throw error;
  }
  const [projectList, overview, operator, notified, saved, outboundProjects] = await Promise.all([
    listProjects(principal),
    getOverview(principal),
    operatorInfo(principal),
    listNotifications(principal, { limit: "1" }),
    listViews(principal),
    listOutboundProjects(principal),
  ]);
  const locale = effectiveLocale(operator.locale, requestHeaders.get("accept-language"));
  const workspaceEnabled = operatorWorkspaceEnabled();
  const serverTime = Date.now();
  const attention = workspaceEnabled
    ? await ticketAttention(
        principal,
        overview.oldest.map((ticket) => ticket.id),
        new Date(serverTime),
      )
    : null;
  const serialize = (ticket: (typeof overview.oldest)[number]) => ({
    ...ticket,
    attention: attention?.get(ticket.id) ?? null,
    createdAt: ticket.createdAt.toISOString(),
    updatedAt: ticket.updatedAt.toISOString(),
    pendingSince: ticket.pendingSince?.toISOString() ?? null,
    remindAt: ticket.remindAt?.toISOString() ?? null,
    resolvedAt: ticket.resolvedAt?.toISOString() ?? null,
    junkAt: ticket.junkAt?.toISOString() ?? null,
  });
  const overviewData = {
    projects: overview.projects,
    oldest: overview.oldest.map(serialize),
  };
  return (
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "de" ? german : english}
      timeZone={operator.timeZone ?? "UTC"}
    >
      <TimeZone zone={operator.timeZone}>
        <Desk
          workspaceEnabled={workspaceEnabled}
          projects={projectList}
          outboundProjects={outboundProjects}
          draftProjects={projectList.filter((project) =>
            outboundMailActions.every((action) => permits(principal, project.id, action)),
          )}
          overview={overviewData}
          operator={{ ...operator, id: principal.id }}
          initialTicketId={parameters.ticket ?? null}
          initialLocale={locale}
          localePreference={operator.locale}
          serverTime={serverTime}
          initialUnread={notified.unread}
          initialViews={saved.views}
          settingsAvailable={
            principal.owner || allowedProjectIds(principal, "project.manage").length > 0
          }
          initialSettings={
            parameters.settings === undefined || parameters.ticket
              ? null
              : { topic: parameters.settings || null, project: parameters.project ?? null }
          }
        />
      </TimeZone>
    </NextIntlClientProvider>
  );
}
