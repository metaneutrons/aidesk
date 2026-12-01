import { redirect } from "next/navigation";
import { renderDeskPage, type DeskSearchParams } from "./desk-page";
import { ticketUrl } from "../domain/navigation";

export const dynamic = "force-dynamic";

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

// The desk serves "/" and, through the rewrite in next.config.ts, "/tickets/<id>" with the ticket in deskTicket.
// Next also passes the parameter of the rewritten path as ticketId; neither belongs to the address of the page.
export default async function Home({ searchParams }: { searchParams: Promise<DeskSearchParams> }) {
  const { deskTicket, ...rest } = await searchParams;
  const parameters = Object.fromEntries(Object.entries(rest).filter(([key]) => key !== "ticketId"));
  const routed = first(deskTicket);
  if (routed) {
    if (parameters.ticket !== undefined || parameters.settings !== undefined)
      redirect(ticketUrl(routed, parameters));
    return renderDeskPage(routed, parameters);
  }
  const legacy = first(parameters.ticket);
  if (legacy) redirect(ticketUrl(legacy, parameters));
  return renderDeskPage(null, parameters);
}
