import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import catalog from "../config/apple-push-catalog.json";

const source = readFileSync(new URL("../config/apple-push-catalog.json", import.meta.url));
const destination = new URL("../src/domain/apple-push-contract.ts", import.meta.url);
const sha256 = createHash("sha256").update(source).digest("hex");
const keys = Object.keys(catalog.messages)
  .map((key) => `    ${JSON.stringify(key)},`)
  .join("\n");
const androidKeys = Object.entries(catalog.androidKeys)
  .map(([event, resource]) => `    ${JSON.stringify(event)}: ${JSON.stringify(resource)},`)
  .join("\n");
const output = `// Generated from config/apple-push-catalog.json by scripts/sync-apple-push-catalog.ts.
export const applePushContract = {
  title: ${JSON.stringify(catalog.title)},
  version: ${String(catalog.version)},
  sha256: "${sha256}",
  keys: [
${keys}
  ],
  androidKeys: {
${androidKeys}
  },
} as const;

export type ApplePushEventKey = (typeof applePushContract.keys)[number];
`;

if (process.argv[2] === "--write") {
  writeFileSync(destination, output);
} else if (readFileSync(destination, "utf8") !== output) {
  throw new Error(
    "Apple push contract is stale. Run pnpm exec tsx scripts/sync-apple-push-catalog.ts --write.",
  );
}
