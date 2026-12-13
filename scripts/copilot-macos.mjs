import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// From the qualified server release, independent of the writable staging tree.
const upstreamPins = {
  "darwin-x64": "c08b7c3dd4e7bcf9a3e16ec6eba29cfa10308e865d196c5f120a3a15f6b3116a",
  "darwin-arm64": "362f2663e967fb9e34a814bac4619cbf89e6b23069c4051ab1f2f686852d0a32",
};
const manifestName = ".paperclip-copilot-closure.json";
const receipt = "desktop-copilot-upstream.json";
const consumers = [
  "drivers/acpx/copilot-closure-pins.js",
  "cli/copilot-metadata-probe.js",
  "cli/acpx-runtime-sidecar.js",
  "cli/acpx-runtime-sidecar.cjs",
  "cli/copilot-metadata-probe.cjs",
];
const sha = data => createHash("sha256").update(data).digest("hex");
const pin = entries => sha(JSON.stringify(entries));
const read = file => JSON.parse(readFileSync(file, "utf8"));

function layout(server) {
  const parent = join(server, "provider-assets/copilot");
  const targets = readdirSync(parent);
  assert.equal(targets.length, 1);
  const target = targets[0];
  assert.ok(Object.hasOwn(upstreamPins, target), target);
  const root = join(parent, target);
  const runner = join(server, "dist/vendor/paperclip-runner");
  const arch = target.slice(7);
  const modules = [
    `distribution/pvrecorder/node_modules/@picovoice/pvrecorder-node/lib/mac/${arch === "x64" ? "x86_64" : "arm64"}/pv_recorder.node`,
    `distribution/webview/node_modules/@webviewjs/webview-${target}/webview.${target}.node`,
  ];
  if (arch === "arm64") {
    modules.push("distribution/foundry-local-sdk/node_modules/foundry-local-sdk/prebuilds/darwin-arm64/foundry_local_napi.node");
  }
  return { target, root, modules, manifest: join(root, manifestName), files: consumers.map(f => join(runner, f)) };
}

function checkFiles(root, entries) {
  const files = new Set([manifestName, ...entries.map(e => e.path)]);
  for (const name of readdirSync(root, { recursive: true })) {
    const stat = lstatSync(join(root, name));
    if (stat.isDirectory()) continue;
    assert.ok(stat.isFile() && files.delete(name), `Unexpected Copilot file: ${name}`);
  }
  assert.equal(files.size, 0, "Missing Copilot files");
  for (const e of entries) {
    const file = join(root, e.path);
    const stat = lstatSync(file);
    assert.equal(stat.size, e.size, e.path);
    assert.equal(Boolean(stat.mode & 0o111), e.executable, e.path);
    assert.equal(sha(readFileSync(file)), e.sha256, e.path);
  }
}

// Validate every upstream byte first. Preserve GitHub signatures and sign only
// the native modules distributed without a Developer ID signature.
export function signCopilot(server, sign) {
  const { target, root, modules, manifest, files } = layout(server);
  const original = read(manifest);
  const before = pin(original.entries);
  assert.equal(before, upstreamPins[target]);
  checkFiles(root, original.entries);
  const signed = structuredClone(original);
  for (const name of modules) {
    const entry = signed.entries.find(e => e.path === name);
    assert.ok(entry, name);
    const file = join(root, name);
    sign(file);
    const data = readFileSync(file);
    entry.size = data.length;
    entry.sha256 = sha(data);
  }
  const after = pin(signed.entries);
  assert.notEqual(after, before);
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.equal(source.split(before).length, 2, file);
    writeFileSync(file, source.replace(before, after));
  }
  writeFileSync(join(server, receipt), JSON.stringify(original), { flag: "wx" });
  writeFileSync(manifest, JSON.stringify(signed));
  verifySignedCopilot(server);
}

export function verifySignedCopilot(server) {
  const { target, root, modules, manifest, files } = layout(server);
  const original = read(join(server, receipt));
  assert.equal(pin(original.entries), upstreamPins[target]);
  const signed = read(manifest);
  const expected = structuredClone(original);
  for (const name of modules) {
    const entry = expected.entries.find(e => e.path === name);
    const data = readFileSync(join(root, name));
    assert.notEqual(sha(data), entry.sha256);
    entry.size = data.length;
    entry.sha256 = sha(data);
  }
  assert.deepEqual(signed, expected);
  checkFiles(root, signed.entries);
  const signedPin = pin(signed.entries);
  for (const file of files) assert.equal(readFileSync(file, "utf8").split(signedPin).length, 2, file);
  return { target, upstreamPin: upstreamPins[target], signedPin, modules };
}

export function githubSignedCopilotFile(path) {
  const name = path.split("/Contents/Resources/app-server/server/provider-assets/copilot/")[1];
  if (!name || !/^darwin-(x64|arm64)\//.test(name)) return false;
  return !name.endsWith("/foundry_local_napi.node") && !name.endsWith("/pv_recorder.node") && !/\/webview\.darwin-(x64|arm64)\.node$/.test(name);
}
