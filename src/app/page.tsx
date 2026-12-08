import { redirect } from "next/navigation";
import { renderDeskPage, type DeskSearchParams } from "./desk-page";
import { settingsPath, ticketUrl } from "../domain/navigation";

export const dynamic = "force-dynamic";

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

// The desk serves "/" and, through the rewrites in next.config.ts, "/tickets/<id>" (the ticket in deskTicket) and the
// paths of the settings and the account (marked by deskRouted). Next also passes the parameters of a rewritten path
// (ticketId, topic, project) as search parameters; only the project is kept, once.
export default async function Home({ searchParams }: { searchParams: Promise<DeskSearchParams> }) {
  const { deskTicket, deskRouted, ...given } = await searchParams;
  const parameters = Object.fromEntries(
    Object.entries(given).filter(([key]) => key !== "ticketId" && key !== "topic"),
  );
  if (Array.isArray(parameters.project)) parameters.project = parameters.project[0];
  const routed = first(deskTicket);
  // An address from before the paths (/?settings=...&project=...) moves to its path.
  if (
    !routed &&
    deskRouted === undefined &&
    parameters.settings !== undefined &&
    !parameters.ticket
  )
    redirect(settingsPath(first(parameters.settings) ?? "", first(parameters.project) ?? null));
  if (routed) {
    if (parameters.ticket !== undefined || parameters.settings !== undefined)
      redirect(ticketUrl(routed, parameters));
    return renderDeskPage(routed, parameters);
  }
  const legacy = first(parameters.ticket);
  if (legacy) redirect(ticketUrl(legacy, parameters));
  return renderDeskPage(null, parameters);
}
