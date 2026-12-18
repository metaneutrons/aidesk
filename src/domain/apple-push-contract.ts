// Generated from config/apple-push-catalog.json by scripts/sync-apple-push-catalog.ts.
export const applePushContract = {
  title: "PostAIngang",
  version: 2,
  sha256: "59eff2d887e6468bcfa70200c5ab2f7e819c6d2973e022dda5f5d1dd02889109",
  keys: [
    "aidesk.push.new_ticket",
    "aidesk.push.customer_reply",
    "aidesk.push.assignment",
    "aidesk.push.mention",
    "aidesk.push.overdue",
    "aidesk.push.reminder_due",
    "aidesk.push.draft",
  ],
  androidKeys: {
    "aidesk.push.new_ticket": "push_new_ticket",
    "aidesk.push.customer_reply": "push_customer_reply",
    "aidesk.push.assignment": "push_assignment",
    "aidesk.push.mention": "push_mention",
    "aidesk.push.overdue": "push_overdue",
    "aidesk.push.reminder_due": "push_reminder_due",
    "aidesk.push.draft": "push_draft",
  },
} as const;

export type ApplePushEventKey = (typeof applePushContract.keys)[number];
