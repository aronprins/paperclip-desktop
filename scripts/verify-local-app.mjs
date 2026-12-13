import { verifyWorkspaceRecovery } from "./workspace-recovery.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [app, arch] = process.argv.slice(2);
assert.ok(app && ["arm64", "x64"].includes(arch));
const read = file => JSON.parse(readFileSync(file, "utf8"));
const pkg = read(new URL("../package.json", import.meta.url));
const root = resolve(app, "Contents/Resources/app-server");
const server = join(root, "server");
verifyWorkspaceRecovery(server);
const modules = join(server, "node_modules");
const target = "darwin-" + arch;
const nativeArch = arch === "x64" ? "x86_64" : arch;
const plist = key => execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :" + key, join(app, "Contents/Info.plist")], {encoding:"utf8"}).trim();
assert.equal(plist("CFBundleShortVersionString"), pkg.version);
assert.equal(plist("CFBundleIdentifier"), "com.paperclipai.app.localtest");
execFileSync("codesign", ["--verify", "--deep", "--strict", app]);
assert.equal(read(join(server, "package.json")).version, pkg.devDependencies["@paperclipai/server"]);
assert.equal(read(join(modules, "@paperclipai/teams-catalog/package.json")).version, pkg.devDependencies["@paperclipai/teams-catalog"]);
assert.ok(statSync(join(server, "ui-dist/index.html")).size);
for (const name of ["skills", "teams"]) assert.ok(statSync(join(modules, "@paperclipai", name + "-catalog/generated/catalog.json")).size);
const migrations = readdirSync(join(modules, "@paperclipai/db/dist/migrations")).filter(name => name.endsWith(".sql")).sort();
assert.ok(migrations.length);
const provider = join(server, "provider-assets/copilot", target);
for (const file of [
  join(app, "Contents/MacOS", plist("CFBundleExecutable")),
  join(root, "node-bin/node"),
  join(modules, "@embedded-postgres", target, "native/bin/postgres"),
  join(modules, "@embedded-postgres", target, "native/bin/initdb"),
  join(provider, "copilot"),
]) {
  execFileSync("lipo", [file, "-verify_arch", nativeArch]);
  execFileSync("codesign", ["--verify", "--strict", file]);
}
const { COPILOT_CLOSURE_SHA256 } = await import(pathToFileURL(join(server, "dist/vendor/paperclip-runner/drivers/acpx/copilot-closure-pins.js")));
const { entries } = read(join(provider, ".paperclip-copilot-closure.json"));
const sha = data => createHash("sha256").update(data).digest("hex");
assert.equal(sha(JSON.stringify(entries)), COPILOT_CLOSURE_SHA256[target]);
for (const entry of entries) {
  const file = join(provider, entry.path);
  assert.equal(sha(readFileSync(file)), entry.sha256, entry.path);
  assert.equal(!!(statSync(file).mode & 0o111), entry.executable, entry.path);
}
console.log("Verified local app", pkg.version, target, migrations.at(-1), entries.length, "pinned Copilot files");
