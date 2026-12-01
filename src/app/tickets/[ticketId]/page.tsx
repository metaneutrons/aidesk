import { redirect } from "next/navigation";
import { renderDeskPage, type DeskSearchParams } from "../../desk-page";
import { ticketUrl } from "../../../domain/navigation";

export const dynamic = "force-dynamic";

export default async function TicketPage({
  params,
  searchParams,
}: {
  params: Promise<{ ticketId: string }>;
  searchParams: Promise<DeskSearchParams>;
}) {
  const [{ ticketId }, parameters] = await Promise.all([params, searchParams]);
  if (parameters.ticket !== undefined || parameters.settings !== undefined)
    redirect(ticketUrl(ticketId, parameters));
  return renderDeskPage(ticketId, parameters);
}
