// After the restore of a backup: erases again what people erased after the backup was taken, from the journal in the
// storage (see src/server/erasure-journal.ts). Prints a summary as one line of JSON; exits 1 when an entry failed.
//   node_modules/.bin/tsx scripts/reapply-erasures.ts [--since <ISO time>]
import { sqlClient } from "../src/server/db";
import { reapplyErasures } from "../src/server/erasure-reapply";

const at = process.argv.indexOf("--since");
const since = at > 0 && process.argv[at + 1] ? new Date(process.argv[at + 1] ?? "") : undefined;
if (since && Number.isNaN(since.getTime())) {
  console.error("--since needs an ISO time");
  process.exit(2);
}
const result = await reapplyErasures(since ? { since } : {});
console.log(JSON.stringify({ event: "erasure.reapplied", ...result }));
await sqlClient().end();
process.exit(result.failed.length ? 1 : 0);
