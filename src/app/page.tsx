import { redirect } from "next/navigation";
import { renderDeskPage, type DeskSearchParams } from "./desk-page";
import { ticketUrl } from "../domain/navigation";

export const dynamic = "force-dynamic";

export default async function Home({ searchParams }: { searchParams: Promise<DeskSearchParams> }) {
  const parameters = await searchParams;
  const legacyTicket = parameters.ticket;
  const ticketId = Array.isArray(legacyTicket) ? legacyTicket[0] : legacyTicket;
  if (ticketId) redirect(ticketUrl(ticketId, parameters));
  return renderDeskPage(null, parameters);
}
