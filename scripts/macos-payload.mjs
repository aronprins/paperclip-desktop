import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, readdirSync, renameSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";

export function checkUpdateSize(zip) {
  const size = statSync(zip).size;
  if (size >= 1_000_000_000) {
    throw Error(`macOS update ZIP must be below 1 GB for older clients: ${zip} (${size} bytes)`);
  }
}

// The server's bundled JS wrappers overlay npm's installed versions. A nested
// platform package left behind by npm can shadow the server's qualified binary.
export function checkProviders(server, arch, discardDir) {
  const read = file => JSON.parse(readFileSync(file, "utf8"));
  const pkg = read(join(server, "package.json"));
  const modules = join(server, "node_modules");
  for (const wrapper of ["@openai/codex", "@anthropic-ai/claude-agent-sdk"]) {
    const platform = wrapper + "-darwin-" + arch;
    const root = join(modules, platform, "package.json");
    const entry = join(modules, wrapper, "package.json");
    const version = read(entry).version;
    const nativeVersion = wrapper === "@openai/codex" ? version + "-darwin-" + arch : version;
    const pin = wrapper === "@openai/codex" ? "npm:@openai/codex@" + nativeVersion : nativeVersion;
    if (pkg.optionalDependencies?.[platform] !== pin || read(root).version !== nativeVersion) {
      throw Error("Unexpected native provider version for " + platform);
    }
    const nested = join(dirname(entry), "node_modules", platform);
    if (discardDir && existsSync(nested)) {
      // Only remove the known stale resolutions from the private staging copy.
      const stale = wrapper === "@openai/codex" ? "0.156.1-darwin-" + arch : "0.3.257";
      if (read(join(nested, "package.json")).version !== stale) {
        throw Error("Review new nested provider before packaging: " + nested);
      }
      renameSync(nested, join(discardDir, basename(platform)));
    }
    if (createRequire(resolve(entry)).resolve(platform + "/package.json") !== realpathSync(root)) {
      throw Error("Unexpected native provider resolution for " + platform);
    }
  }
}

export function isPostgresAlias(file, target) {
  return /\/node_modules\/@embedded-postgres\/darwin-(arm64|x64)\/native\/lib\/[^/]+\.dylib$/.test(file)
    && /^lib[\w+-]+(?:\.\d+)+\.dylib$/.test(target)
    && basename(file).split(".")[0] === target.split(".")[0]
    && lstatSync(join(dirname(file), target)).isFile();
}

export function preparePostgres(server, arch) {
  const native = join(server, "node_modules/@embedded-postgres", "darwin-" + arch, "native");
  const cpu = arch === "x64" ? "x86_64" : "arm64";
  for (const folder of ["lib", "bin"]) {
    for (const entry of readdirSync(join(native, folder), { withFileTypes: true })) {
      const file = join(native, folder, entry.name);
      if (entry.isSymbolicLink() && folder === "lib" && entry.name.endsWith(".dylib")) {
        if (!isPostgresAlias(file, readlinkSync(file))) throw Error("Invalid PostgreSQL link: " + file);
      }
      if (!entry.isFile() || !(entry.name.endsWith(".dylib") || ["postgres", "initdb", "pg_ctl"].includes(entry.name))) continue;
      const cpus = execFileSync("lipo", ["-archs", file], { encoding: "utf8" }).trim().split(/\s+/);
      if (!cpus.includes(cpu)) throw Error("Missing " + cpu + " in " + file);
      if (cpus.length > 1) execFileSync("lipo", [file, "-thin", cpu, "-output", file]);
    }
  }
}

// The qualified runner checks the signed executable's exact digest.
export function isClaudeBinary(file) {
  return /\/app-server\/server\/node_modules\/@anthropic-ai\/claude-agent-sdk-darwin-(x64|arm64)\/claude$/.test(file);
}
