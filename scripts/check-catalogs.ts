import applePushCatalog from "../config/apple-push-catalog.json";
import { aiTasks } from "../src/domain/ai";
import { notificationKinds } from "../src/domain/notifications";
import { validateCatalog } from "../src/domain/catalogs";
import { actionKey, actions } from "../src/domain/permissions";
import english from "../src/i18n/en.json";
import german from "../src/i18n/de.json";
validateCatalog(english, english);
validateCatalog(english, german);
for (const action of actions) {
  const key = actionKey(action);
  if (!Object.hasOwn(english, key)) throw new Error(`Missing permission label: ${key}`);
}
for (const task of aiTasks) {
  const suffix = task.replace(".", "_");
  for (const key of [`aiTask_${suffix}`, `aiContext_${suffix}`]) {
    if (!Object.hasOwn(english, key)) throw new Error(`Missing AI task message: ${key}`);
  }
}
const applePushKeys = [...notificationKinds, "customer_reply", "reminder_due"].map(
  (kind) => `aidesk.push.${kind}`,
);
if (
  !Number.isSafeInteger(applePushCatalog.version) ||
  applePushCatalog.version < 1 ||
  !applePushCatalog.title.trim() ||
  applePushKeys.length !== Object.keys(applePushCatalog.messages).length ||
  applePushKeys.some((key) => !Object.hasOwn(applePushCatalog.messages, key))
) {
  throw new Error("Invalid Apple push catalog version, title or notification keys");
}
for (const [key, translations] of Object.entries(applePushCatalog.messages)) {
  if (
    Object.keys(translations).length !== 2 ||
    [translations.de, translations.en].some((body) => !body.trim() || /[{}\r\n]/u.test(body))
  ) {
    throw new Error(`Apple push message ${key} needs a fixed, single-line German and English body`);
  }
}
console.log("English/German interface and Apple push catalogs validated.");
