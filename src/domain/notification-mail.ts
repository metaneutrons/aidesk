import type { NotificationKind } from "./notifications";
// The mail that tells an operator about a notification: the kind, the number and the subject of the ticket, and a link
// to it, and nothing else. The subject is text of a customer; it is cut and written so that it can neither add a line to
// the header nor a link or a format to the body.
const subjectCeiling = 150;
export const cleanSubject = (value: string): string =>
  value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, subjectCeiling);
// Marks of Markdown and of HTML are written as text.
export const plainText = (value: string): string =>
  cleanSubject(value).replace(/[\\`*_{}[\]()#+\-.!|<>~&]/g, "\\$&");
type NotificationLabels = Pick<
  typeof import("../i18n/en.json"),
  `notificationKind_${NotificationKind}` | "openTicket" | "notificationMailNote"
>;
export interface NotificationMailValues {
  project: string;
  number: number | null;
  subject: string;
  url: string;
}
const ticket = (values: NotificationMailValues) =>
  `${values.number === null ? "" : `#${String(values.number)} `}${cleanSubject(values.subject)}`;
export const notificationMailSubject = (
  labels: NotificationLabels,
  kind: NotificationKind,
  values: NotificationMailValues,
): string =>
  `[${cleanSubject(values.project)}] ${labels[`notificationKind_${kind}`]}: ${ticket(values)}`;
export function notificationMailMarkdown(
  labels: NotificationLabels,
  kind: NotificationKind,
  values: NotificationMailValues,
): string {
  const line = `**${labels[`notificationKind_${kind}`]}** · ${plainText(values.project)}`;
  const about = `${values.number === null ? "" : `#${String(values.number)} `}${plainText(values.subject)}`;
  const { openTicket: open, notificationMailNote: note } = labels;
  return `${line}\n\n${about}\n\n[${open}](${values.url})\n\n${note}`;
}
