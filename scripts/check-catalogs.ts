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
console.log("English/German keys and ICU messages validated.");
