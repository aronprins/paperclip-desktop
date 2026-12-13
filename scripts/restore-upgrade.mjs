import { resolve } from "node:path";
import { restoreUpgrade } from "../dist/upgrade-backup.js";

if (process.argv.length !== 4) {
  throw new Error("Usage: node scripts/restore-upgrade.mjs <backup-directory> <new-empty-path>");
}
const destination = resolve(process.argv[3]);
await restoreUpgrade(resolve(process.argv[2]), destination);
console.log("Restored and verified a separate copy at", destination);
