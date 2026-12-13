#!/usr/bin/env node

/**
 * Installs @paperclipai/server from npm into per-architecture staging
 * directories, then assembles the server bundle that electron-builder packages
 * into the app.
 */

import { patchWorkspaceRecovery } from "./workspace-recovery.mjs";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  installDarwinEsbuildBinary,
  normalizeDarwinEsbuildBinaries,
} from "./esbuild-normalization.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");

const stagingRootDir = path.join(projectRoot, "build", "server-staging");
const bundleRootDir = path.join(projectRoot, "build", "server-bundle");

const projectPkg = JSON.parse(readFileSync(path.join(projectRoot, "package.json"), "utf8"));
const serverVersion = projectPkg.devDependencies["@paperclipai/server"];
if (!serverVersion) {
  console.error("[prepare-server] @paperclipai/server not found in devDependencies");
  process.exit(1);
}
const teamsCatalogVersion = projectPkg.devDependencies["@paperclipai/teams-catalog"];
if (!teamsCatalogVersion) {
  console.error("[prepare-server] @paperclipai/teams-catalog not found in devDependencies");
  process.exit(1);
}

const serverBundleOverrides = projectPkg.pnpm.overrides;

console.log(`[prepare-server] Target server version: @paperclipai/server@${serverVersion}`);
console.log(
  `[prepare-server] Target teams catalog version: @paperclipai/teams-catalog@${teamsCatalogVersion}`,
);

const platform = process.platform;
const nodePlatform = platform === "win32" ? "win32" : platform;
const ebPlatform = platform === "darwin" ? "mac" : platform === "win32" ? "win" : "linux";
const targetArches = platform === "darwin" ? ["x64", "arm64"] : ["x64"];

rmSync(stagingRootDir, { recursive: true, force: true });
rmSync(bundleRootDir, { recursive: true, force: true });

mkdirSync(stagingRootDir, { recursive: true });
mkdirSync(bundleRootDir, { recursive: true });

function fixDylibSymlinks(libDir) {
  if (!existsSync(libDir)) return;

  for (const file of readdirSync(libDir)) {
    const match = file.match(/^(lib[^.]+)\.(\d+)(\.\d+)+\.dylib$/);
    if (!match) continue;

    const base = match[1];
    const major = match[2];

    for (const alias of [`${base}.${major}.dylib`, `${base}.dylib`]) {
      const aliasPath = path.join(libDir, alias);
      try {
        lstatSync(aliasPath);
        rmSync(aliasPath, { force: true });
      } catch {
        // ignore missing alias
      }

      symlinkSync(file, aliasPath);
      console.log(`[prepare-server]   ${alias} -> ${file}`);
    }
  }
}

function removeFinderDuplicates(rootDir) {
  function* walkDir(dir) {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);

      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }

      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        yield* walkDir(full);
      } else {
        yield full;
      }
    }
  }

  const duplicates = [];
  for (const file of walkDir(rootDir)) {
    const base = path.basename(file);
    if (/ \d+(\.[^/]+)?$/.test(base) && / \d+/.test(base)) {
      duplicates.push(file);
    }
  }

  if (duplicates.length === 0) {
    console.log("[prepare-server] No Finder duplicates found.");
    return;
  }

  console.warn(`[prepare-server] WARNING: found ${duplicates.length} Finder duplicate file(s). Removing them now.`);
  for (const file of duplicates) {
    rmSync(file, { force: true });
    console.warn(`[prepare-server]   removed: ${path.relative(rootDir, file)}`);
  }
}

function validateMigrations(bundleServerDir) {
  const migrationsDir = path.join(
    bundleServerDir,
    "node_modules",
    "@paperclipai",
    "db",
    "dist",
    "migrations",
  );

  if (!existsSync(migrationsDir)) {
    console.error(`[prepare-server] ERROR: Migrations directory not found at ${migrationsDir}`);
    process.exit(1);
  }

  const sqlFiles = readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).sort();
  console.log(`[prepare-server] Migration files validated: ${sqlFiles.length} SQL file(s) present.`);
  if (sqlFiles.length === 0) {
    console.error("[prepare-server] ERROR: No migration SQL files found in @paperclipai/db. The app will fail to initialise the database.");
    process.exit(1);
  }
}

function dependencyDir(nodeModulesDir, dependency) {
  return path.join(nodeModulesDir, ...dependency.split("/"));
}

function promoteServerRuntimeDependencies(serverPkgDir, bundleServerDir) {
  const serverPackageJson = JSON.parse(
    readFileSync(path.join(serverPkgDir, "package.json"), "utf8"),
  );
  const dependencies = Object.keys(serverPackageJson.dependencies ?? {}).sort();
  const serverNodeModules = path.join(serverPkgDir, "node_modules");
  const bundleNodeModules = path.join(bundleServerDir, "node_modules");

  // The packaged server is relocated from node_modules/@paperclipai/server to
  // the bundle root. Recreate the module lookup environment it had before the
  // move: hoisted packages are already present, and nested packages must
  // overlay them because npm nested those versions intentionally.
  if (existsSync(serverNodeModules)) {
    // Both install trees have generated .bin links. Node 24 cannot merge
    // conflicting shim directories, and the packaged server never uses them.
    cpSync(serverNodeModules, bundleNodeModules, {
      recursive: true, force: true, verbatimSymlinks: true,
      filter: source => source !== path.join(serverNodeModules, ".bin"),
    });
  }

  const missing = dependencies.filter((dependency) => {
    const target = dependencyDir(bundleNodeModules, dependency);
    return !existsSync(path.join(target, "package.json"));
  });
  if (missing.length > 0) {
    throw new Error(
      `Installed @paperclipai/server is missing runtime dependencies: ${missing.join(", ")}`,
    );
  }

  console.log(
    `[prepare-server] Promoted the nested server dependency environment for root resolution (${dependencies.length} direct dependencies).`,
  );
}

for (const arch of targetArches) {
  const variant = `${ebPlatform}-${arch}`;
  const stagingDir = path.join(stagingRootDir, variant);
  const bundleDir = path.join(bundleRootDir, variant);
  const bundleServerDir = path.join(bundleDir, "server");

  console.log(`[prepare-server] Installing runtime bundle for ${variant}...`);

  mkdirSync(stagingDir, { recursive: true });
  writeFileSync(
    path.join(stagingDir, "package.json"),
    JSON.stringify(
      {
        private: true,
        dependencies: {
          "@paperclipai/server": serverVersion,
          "@paperclipai/teams-catalog": teamsCatalogVersion,
        },
        overrides: serverBundleOverrides,
      },
      null,
      2,
    ),
  );

  execFileSync(
    "npm",
    ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts", `--os=${nodePlatform}`, `--cpu=${arch}`],
    {
      cwd: stagingDir,
      stdio: "inherit",
    },
  );

  console.log(`[prepare-server] Assembling server bundle for ${variant}...`);
  mkdirSync(bundleServerDir, { recursive: true });

  const serverPkgDir = path.join(stagingDir, "node_modules", "@paperclipai", "server");

  // npm runs install scripts with the host architecture even for --cpu.
  // Hydrate only the target's PostgreSQL and use upstream's pinned Copilot extractor.
  const pgInstall = path.join(stagingDir, "node_modules", "@embedded-postgres", `${platform}-${arch}`, "scripts", "hydrate-symlinks.js");
  if (existsSync(pgInstall)) execFileSync(process.execPath, [pgInstall], { cwd: path.dirname(path.dirname(pgInstall)) });
  const { COPILOT_DISTRIBUTIONS, materializePinnedCopilotBinary } = await import(
    pathToFileURL(path.join(serverPkgDir, "dist/materialize-copilot-binary.mjs"))
  );
  const target = `${platform}-${arch}`;
  if (COPILOT_DISTRIBUTIONS[target]) {
    const require = createRequire(path.join(serverPkgDir, "package.json"));
    const packageRoot = path.dirname(require.resolve(COPILOT_DISTRIBUTIONS[target].packageName));
    const targetDirectory = path.join(bundleServerDir, "provider-assets/copilot", target);
    mkdirSync(targetDirectory, { recursive: true });
    const result = materializePinnedCopilotBinary({ packageRoot, platform, architecture: arch, targetDirectory });
    const { COPILOT_CLOSURE_SHA256 } = await import(
      pathToFileURL(path.join(serverPkgDir, "dist/vendor/paperclip-runner/drivers/acpx/copilot-closure-pins.js"))
    );
    if (result.closureSha256 !== COPILOT_CLOSURE_SHA256[target]) throw new Error("Copilot closure mismatch");
  }

  cpSync(path.join(serverPkgDir, "dist"), path.join(bundleServerDir, "dist"), { recursive: true });
  cpSync(path.join(serverPkgDir, "package.json"), path.join(bundleServerDir, "package.json"));
  patchWorkspaceRecovery(bundleServerDir);

  const skillsSrc = path.join(serverPkgDir, "skills");
  if (existsSync(skillsSrc)) {
    cpSync(skillsSrc, path.join(bundleServerDir, "skills"), { recursive: true });
  }

  // The server package already contains its matching production UI.
  const ui = path.join(serverPkgDir, "ui-dist");
  if (existsSync(path.join(ui, "index.html"))) {
    cpSync(ui, path.join(bundleServerDir, "ui-dist"), { recursive: true });
  }
  cpSync(path.join(stagingDir, "node_modules"), path.join(bundleServerDir, "node_modules"), {
    recursive: true, verbatimSymlinks: true,
    filter: source => source !== serverPkgDir && source !== path.join(stagingDir, "node_modules", "@github", `copilot-${target}`),
  });
  promoteServerRuntimeDependencies(serverPkgDir, bundleServerDir);
  rmSync(path.join(bundleServerDir, "node_modules", ".bin"), { recursive: true, force: true });

  if (platform === "darwin") {
    console.log(`[prepare-server] Fixing dylib symlinks for ${variant} embedded-postgres...`);
    const embeddedPgScope = path.join(bundleServerDir, "node_modules", "@embedded-postgres");
    if (existsSync(embeddedPgScope)) {
      for (const pkgArch of readdirSync(embeddedPgScope)) {
        const libDir = path.join(embeddedPgScope, pkgArch, "native", "lib");
        fixDylibSymlinks(libDir);
      }
    }
    const esbuildCacheRoot = path.join(stagingDir, ".paperclip-esbuild-platform");
    const normalizedEsbuildTargets = normalizeDarwinEsbuildBinaries({
      bundleServerDir,
      arch,
      resolvePlatformBinary: ({ version }) =>
        installDarwinEsbuildBinary({
          arch,
          version,
          cacheRootDir: esbuildCacheRoot,
          execFileSync,
        }),
    });
    for (const target of normalizedEsbuildTargets) {
      console.log(
        `[prepare-server] Normalized ${path.relative(bundleServerDir, target.binaryPath)} for darwin-${arch}.`,
      );
    }
  }

  console.log(`[prepare-server] Scanning ${variant} bundle for Finder duplicate files...`);
  removeFinderDuplicates(bundleDir);
  validateMigrations(bundleServerDir);
  rmSync(stagingDir, { recursive: true, force: true });
}

const NODE_VERSION = "v24.21.0";
const arches = platform === "darwin" ? ["x64", "arm64"] : ["x64"];
const nodeDownloadPlatform = platform === "win32" ? "win" : platform;
const nodeBinDir = path.join(projectRoot, "build", "node-bin");

for (const arch of arches) {
  const destDir = path.join(nodeBinDir, `${ebPlatform}-${arch}`);
  const destBin = path.join(destDir, platform === "win32" ? "node.exe" : "node");
  const versionMarker = path.join(destDir, ".node-version");

  const cachedVersion = existsSync(versionMarker)
    ? readFileSync(versionMarker, "utf8").trim()
    : null;
  if (existsSync(destBin) && cachedVersion === NODE_VERSION) {
    console.log(`[prepare-server] Node ${NODE_VERSION} ${arch} already downloaded, skipping`);
    continue;
  }

  if (existsSync(destDir)) {
    console.log(
      `[prepare-server] Replacing cached Node ${cachedVersion ?? "of unknown version"} for ${arch}`,
    );
    rmSync(destDir, { recursive: true, force: true });
  }
  mkdirSync(destDir, { recursive: true });

  const ext = platform === "win32" ? "zip" : "tar.gz";
  const archiveName = `node-${NODE_VERSION}-${nodeDownloadPlatform}-${arch}`;
  const url = `https://nodejs.org/dist/${NODE_VERSION}/${archiveName}.${ext}`;
  const archivePath = path.join(destDir, `node.${ext}`);

  console.log(`[prepare-server] Downloading Node ${NODE_VERSION} for ${nodeDownloadPlatform}-${arch}...`);

  if (platform === "win32") {
    execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "Invoke-WebRequest -Uri $args[0] -OutFile $args[1]", url, archivePath],
      { stdio: "inherit" },
    );
  } else {
    execFileSync("curl", ["-fsSL", "-o", archivePath, url], { stdio: "inherit" });
  }

  if (platform === "win32") {
    execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "Expand-Archive -Path $args[0] -DestinationPath $args[1] -Force", archivePath, destDir],
      { stdio: "inherit" },
    );
    cpSync(path.join(destDir, archiveName, "node.exe"), destBin);
    rmSync(path.join(destDir, archiveName), { recursive: true, force: true });
  } else {
    execFileSync(
      "tar",
      ["-xzf", archivePath, "-C", destDir, "--strip-components=2", `${archiveName}/bin/node`],
      { stdio: "inherit" },
    );
  }

  rmSync(archivePath, { force: true });
  writeFileSync(versionMarker, `${NODE_VERSION}\n`);
  console.log(`[prepare-server] Node ${NODE_VERSION} ${arch} ready at ${destBin}`);
}

console.log("[prepare-server] Cleaning up staging directories...");
rmSync(stagingRootDir, { recursive: true, force: true });

console.log("[prepare-server] Done.");
