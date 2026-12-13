import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { patchWorkspaceRecovery, verifyWorkspaceRecovery } from "../scripts/workspace-recovery.mjs";

test("workspace recovery patch accepts only the pinned input and verifies packaged output", t => {
  const root = mkdtempSync(join(tmpdir(), "workspace-patch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = "dist/services/workspace-runtime.js";
  mkdirSync(join(root, "dist/services"), { recursive: true });
  copyFileSync(join("node_modules/@paperclipai/server", file), join(root, file));
  assert.throws(() => verifyWorkspaceRecovery(root), /missing/);
  patchWorkspaceRecovery(root);
  verifyWorkspaceRecovery(root);
  appendFileSync(join(root, file), "\n// new upstream implementation");
  assert.throws(() => patchWorkspaceRecovery(root), /runtime changed/);
  assert.throws(() => verifyWorkspaceRecovery(root), /missing/);
});
