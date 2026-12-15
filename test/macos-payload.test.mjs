import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkProviders, checkUpdateSize, isPostgresAlias } from "../scripts/macos-payload.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "desktop-payload-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("the updater budget checks actual file size at the decimal GB boundary", t => {
  const file = join(fixture(t), "update.zip");
  writeFileSync(file, "");
  truncateSync(file, 999_999_999);
  checkUpdateSize(file);
  truncateSync(file, 1_000_000_000);
  assert.throws(() => checkUpdateSize(file), /below 1 GB/);
});

test("only sibling PostgreSQL library aliases are preserved", t => {
  const dir = join(fixture(t), "node_modules/@embedded-postgres/darwin-arm64/native/lib");
  mkdirSync(dir, { recursive: true });
  const alias = join(dir, "libicuuc.77.dylib");
  writeFileSync(join(dir, "libicuuc.77.1.dylib"), "");
  assert(isPostgresAlias(alias, "libicuuc.77.1.dylib"));
  assert(!isPostgresAlias(alias, "../libicuuc.77.1.dylib"));
  assert(!isPostgresAlias(alias, "libcrypto.3.dylib"));
});

for (const arch of ["x64", "arm64"]) {
  test("staged wrappers resolve the qualified " + arch + " provider binaries", t => {
    const dir = fixture(t);
    const server = join(dir, "server");
    const modules = join(server, "node_modules");
    const optionalDependencies = {};
    function pkg(folder, data) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "package.json"), JSON.stringify(data));
    }
    for (const [wrapper, version, stale] of [
      ["@openai/codex", "0.170.0", "0.156.1"],
      ["@anthropic-ai/claude-agent-sdk", "0.3.328", "0.3.257"],
    ]) {
      const platform = wrapper + "-darwin-" + arch;
      const suffix = wrapper === "@openai/codex" ? "-darwin-" + arch : "";
      optionalDependencies[platform] = (suffix ? "npm:@openai/codex@" : "") + version + suffix;
      pkg(join(modules, wrapper), { version });
      pkg(join(modules, platform), { version: version + suffix });
      pkg(join(modules, wrapper, "node_modules", platform), { version: stale + suffix });
    }
    pkg(server, { optionalDependencies });
    checkProviders(server, arch, dir);
    checkProviders(server, arch);
    pkg(join(modules, "@openai/codex-darwin-" + arch), { version: "unexpected" });
    assert.throws(() => checkProviders(server, arch), /version/);
  });
}
