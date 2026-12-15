import test from "node:test";
import assert from "node:assert/strict";
import { availableVersion, nextVersion } from "../scripts/release-version.mjs";

test("Desktop follows stable, including hotfix collisions and calendar rollover", () => {
  const base = "2026.1207.0", fix = "2026.1207.1";
  assert.equal(nextVersion("3.2.15", "2026.1001.0", base), base);
  assert.equal(nextVersion(base, base, base, "window fix"), fix);
  assert.equal(nextVersion(fix, base, fix), "2026.1207.2");
  assert.equal(nextVersion(fix, base, "2026.1210.0"), "2026.1210.0");
  assert.equal(nextVersion(fix, base, "2027.101.0"), "2027.101.0");
  for (const invalid of [base, "2026.1106.0", base + "-beta", base + "+desktop.1"]) {
    assert.throws(() => nextVersion(base, base, invalid));
  }
});

test("a replacement draft skips reserved tags only with a documented reason", () => {
  const taken = version => ["2026.1214.0", "2026.1214.1"].includes(version);
  assert.throws(() => availableVersion("2026.1214.0", "", taken), /tag already exists/);
  assert.equal(availableVersion("2026.1214.0", "smaller update", taken), "2026.1214.2");
});
