import applePushCatalog from "../config/apple-push-catalog.json";
import { aiTasks } from "../src/domain/ai";
import { notificationKinds } from "../src/domain/notifications";
import { locales } from "../src/domain/locale";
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
const androidPushKeys = applePushCatalog.androidKeys;
const expectedAndroidPushKeys = Object.fromEntries(
  applePushKeys.map((key) => [key, `push_${key.slice("aidesk.push.".length)}`]),
);
if (
  !Number.isSafeInteger(applePushCatalog.version) ||
  applePushCatalog.version < 1 ||
  !applePushCatalog.title.trim() ||
  applePushKeys.length !== Object.keys(applePushCatalog.messages).length ||
  applePushKeys.some((key) => !Object.hasOwn(applePushCatalog.messages, key)) ||
  Object.keys(androidPushKeys).length !== applePushKeys.length ||
  applePushKeys.some((key) => !Object.hasOwn(androidPushKeys, key)) ||
  applePushKeys.some(
    (key) => androidPushKeys[key as keyof typeof androidPushKeys] !== expectedAndroidPushKeys[key],
  ) ||
  Object.entries(androidPushKeys).some(
    ([event, resource]) =>
      !applePushKeys.includes(event) || !/^[a-z][a-z0-9_]{0,99}$/.test(resource),
  )
) {
  throw new Error("Invalid Apple push catalog version, title or notification keys");
}
for (const [key, translations] of Object.entries(applePushCatalog.messages)) {
  if (
    Object.keys(translations).length !== locales.length ||
    locales.some((locale) => !Object.hasOwn(translations, locale)) ||
    locales.some((locale) => {
      const body = translations[locale];
      return typeof body !== "string" || !body.trim() || /[{}\r\n]/u.test(body);
    })
  ) {
    throw new Error(`Apple and Android push message ${key} needs a fixed body in every locale`);
  }
}
console.log("English/German interface and nine-locale Apple/Android push catalogs validated.");
