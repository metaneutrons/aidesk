// Generated from config/apple-push-catalog.json by scripts/sync-apple-push-catalog.ts.
export const applePushContract = {
  title: "AIdesk",
  version: 1,
  sha256: "a757761b4f1c6e945a10a4df5c9a1f6efe35f836120318b9c0822fc768a515f7",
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
