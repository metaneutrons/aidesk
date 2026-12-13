// Generated from config/apple-push-catalog.json by scripts/sync-apple-push-catalog.ts.
export const applePushContract = {
  title: "PostAIngang",
  version: 1,
  sha256: "76903acdd6269893fbb11b619ba7953cb785e748a2e63b0915fb2c0478f37120",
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
