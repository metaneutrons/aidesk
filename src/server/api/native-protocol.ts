import packageInfo from "../../../package.json";
import { z } from "zod";

export const nativeProtocolHeader = "X-AIdesk-Protocol";
export const nativeProtocol = { min: 1, max: 1 } as const;
export const legacyNativeProtocol = 1;
export const serverVersion = packageInfo.version;
export const nativeProtocolRange = z.object({
  min: z.number().int(),
  max: z.number().int(),
});

// A native device is a personal workspace credential. Administration and sign-in
// management continue to require the browser session, even for the same operator.
export const nativeOperations = new Set([
  "projects.list",
  "tags.list",
  "tickets.list",
  "tickets.inbox_views",
  "tickets.search",
  "tickets.queue",
  "tickets.get",
  "tickets.reply",
  "tickets.recipients",
  "tickets.outbound",
  "tickets.status",
  "tickets.assign",
  "tickets.assignees",
  "tickets.triage",
  "tickets.reminder",
  "tickets.tags",
  "tickets.assist_draft",
  "tickets.translate_draft",
  "translations.list",
  "translations.request",
  "attachments.get",
  "attachments.read",
  "messages.original_text",
  "messages.original_preview",
  "overview.get",
  "folders.counts",
  "operator.profile_get",
  "notifications.list",
  "notifications.get",
  "notifications.read",
  "notifications.preferences_get",
  "operator.drafts_list",
  "operator.drafts_sync",
  "operator.send_receipt",
  "operator.drafts_put",
  "operator.drafts_send",
  "operator.drafts_discard",
  "operator.inbound_suggestion",
  "tickets.composer_context",
  "tickets.outbound_assist",
  "trash.list",
  "trash.get",
  "tickets.trash",
  "trash.restore",
  "trash.erase",
  "trash.empty",
  "junk.list",
  "junk.get",
  "junk.restore",
  "junk.erase",
  "tickets.junk",
  "tickets.restore",
  "erasure.ticket_preview",
  "erasure.ticket",
  "operator.push_devices_list",
  "operator.push_devices_register",
  "operator.push_devices_revoke",
  "device_pairing.list",
  "device_pairing.revoke",
]);

// Headerless released clients speak v1. The implicit version never advances with the server.
export function nativeProtocolRejection(
  header: string | null,
  supported: { min: number; max: number } = nativeProtocol,
) {
  const version = header === null ? legacyNativeProtocol : Number(header);
  if (header !== null && (!/^[1-9]\d*$/.test(header) || !Number.isSafeInteger(version))) {
    return { status: 400, body: { error: "invalid_input" } } as const;
  }
  if (version >= supported.min && version <= supported.max) return null;
  return {
    status: 409,
    body: {
      error: version < supported.min ? "client_update_required" : "server_update_required",
      clientProtocol: supported,
      serverVersion,
    },
  } as const;
}
