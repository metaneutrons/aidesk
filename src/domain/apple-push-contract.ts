// Generated from config/apple-push-catalog.json by scripts/sync-apple-push-catalog.ts.
export const applePushContract = {
  title: "aidesk",
  version: 1,
  sha256: "17f36c0c16808960dab5c1b90245191f365129645ae79b8c1738da712f9b7b45",
  keys: [
    "aidesk.push.new_ticket",
    "aidesk.push.customer_reply",
    "aidesk.push.assignment",
    "aidesk.push.mention",
    "aidesk.push.overdue",
    "aidesk.push.reminder_due",
    "aidesk.push.draft",
  ],
} as const;

export type ApplePushEventKey = (typeof applePushContract.keys)[number];
