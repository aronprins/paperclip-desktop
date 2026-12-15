import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Temporary Desktop fix for @paperclipai/server 2026.1207.0 and 2026.1214.0. On upgrade,
// rerun smoke-workspace-recovery.mjs on upstream before retiring or rebasing.
const original = "5b7d32903d09b6eeef6cdb8b2b36dbbe8c509d1e1d68ebd9f3bced53115518de";
const patched = "8bb47fd4f6ee705e8f69d69f52fd52cd2ccf9cbbc8629e18913dac37cd08425f";
const digest = text => createHash("sha256").update(text).digest("hex");
const runtime = server => join(server, "dist/services/workspace-runtime.js");

export function patchWorkspaceRecovery(server) {
  const file = runtime(server);
  const source = readFileSync(file, "utf8");
  if (digest(source) !== original) throw Error("Workspace runtime changed. Review Desktop recovery patch before packaging.");
  // A spawn error can settle readiness during the DB write. Observe it before
  // yielding, retaining the original rejecting promise for the normal await.
  // A failed record may already be stopped by the time persistence finishes.
  const result = source.replace(
    "    return { record, readiness: readinessPromise };",
    "    readinessPromise.catch(() => undefined);\n    return { record, readiness: readinessPromise };",
  ).replace(
    `if (options?.deferReadiness && started.record.status === "starting" && !started.record.reused) {
            // Attach a rejection handler immediately; the caller awaits the same promise after
            // the DB transaction commits, but transaction failures may skip that wait path.
            started.readiness.catch(() => undefined);`,
    "if (options?.deferReadiness && !started.record.reused) {",
  );
  if (digest(result) !== patched) throw Error("Incomplete Desktop workspace recovery patch");
  writeFileSync(file, result);
}

export function verifyWorkspaceRecovery(server) {
  if (digest(readFileSync(runtime(server))) !== patched) {
    throw Error("Packaged workspace runtime is missing the verified Desktop recovery fix");
  }
}
