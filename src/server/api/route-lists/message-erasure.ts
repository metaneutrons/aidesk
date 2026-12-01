import {
  messageErasureConfirm,
  messageErasurePreview,
  messageErasureResult,
} from "../../../domain/message-erasure";
import { eraseMessage, previewMessageErasure } from "../../message-erasure";
import type { Route } from "../route-types";

export const MessageErasureRoutes: Route[] = [
  {
    id: "erasure.message_preview",
    mcp: { not: "A message can be erased only by a person after reading what goes" },
    method: "GET",
    path: "/messages/{messageId}/erasure",
    tag: "Privacy",
    summary:
      "What erasing one message would remove from its ticket, and what is out of reach, before a person confirms it",
    access: "data.erase",
    response: messageErasurePreview,
    run: ({ principal, params }) => previewMessageErasure(principal, params.messageId ?? ""),
  },
  {
    id: "erasure.message",
    mcp: { not: "A message can be erased only by a person after reading what goes" },
    method: "POST",
    path: "/messages/{messageId}/erase",
    tag: "Privacy",
    summary:
      "Erase one message with its files, translations and queued work; confirms the counts and what was out of reach in the preview",
    access: "data.erase",
    body: messageErasureConfirm,
    response: messageErasureResult,
    run: ({ principal, params, input }) => eraseMessage(principal, params.messageId ?? "", input),
  },
];
