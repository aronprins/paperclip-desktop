import { checkProviders, isClaudeBinary, isPostgresAlias, preparePostgres } from "./macos-payload.mjs";
import { signCopilot } from "./copilot-macos.mjs";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";

const MACH_O_MAGICS = new Set([
  "feedface",
  "cefaedfe",
  "feedfacf",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

function removeBrokenSymlinks(dir) {
  if (!existsSync(dir)) return;

  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let stat;

    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }

    if (stat.isSymbolicLink()) {
      try {
        const target = readlinkSync(full);
        const resolved = target.startsWith("/") ? target : join(dir, target);
        if (!existsSync(resolved)) {
          rmSync(full, { force: true });
        }
      } catch {
        rmSync(full, { force: true });
      }
      continue;
    }

    if (stat.isDirectory()) {
      removeBrokenSymlinks(full);
    }
  }
}

function walkBundleEntries(dir, visit) {
  if (!existsSync(dir)) return;

  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let stat;

    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }

    visit(full, entry, stat);

    if (!stat.isSymbolicLink() && stat.isDirectory()) {
      walkBundleEntries(full, visit);
    }
  }
}

function removeFinderMetadata(root) {
  walkBundleEntries(root, (full, entry) => {
    if (entry === ".DS_Store" || entry.startsWith("._")) {
      rmSync(full, { force: true });
    }
  });
}

function stripBundleMetadata(appPath) {
  removeBrokenSymlinks(join(appPath, "Contents"));

  try {
    execFileSync("dot_clean", [appPath]);
  } catch {
    // Best effort only.
  }

  removeFinderMetadata(appPath);
  execFileSync("xattr", ["-cr", appPath]);
}

function dereferenceSymlinks(dir) {
  if (!existsSync(dir)) return;

  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let stat;

    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }

    if (stat.isSymbolicLink()) {
      const target = readlinkSync(full);
      if (isPostgresAlias(full, target)) continue;
      const resolved = target.startsWith("/") ? target : join(dirname(full), target);
      if (!existsSync(resolved)) {
        rmSync(full, { force: true });
        continue;
      }

      rmSync(full, { force: true });
      cpSync(resolved, full, {
        recursive: true,
        dereference: true,
        preserveTimestamps: true,
      });
      continue;
    }

    if (stat.isDirectory()) {
      dereferenceSymlinks(full);
    }
  }
}

function moveServer(context, appServerPath) {
  const source = join(context.packager.projectDir, "app-server", "server");
  const target = join(appServerPath, "server");
  renameSync(source, target);
  const cpu = execFileSync("lipo", ["-archs", join(appServerPath, "node-bin/node")], { encoding: "utf8" }).trim();
  if (!["x86_64", "arm64"].includes(cpu)) throw Error("Unexpected Node architecture: " + cpu);
  const arch = cpu === "x86_64" ? "x64" : "arm64";
  checkProviders(target, arch, dirname(source));
  preparePostgres(target, arch);
  // Drop build-time declarations and source maps only in the staged dependency
  // tree. Leave the qualified provider assets and runner distribution intact.
  walkBundleEntries(join(target, "node_modules"), (file, name, stat) => {
    if (stat.isFile() && /\.(?:d\.ts|[cm]?js\.map|d\.ts\.map)$/.test(name)) rmSync(file);
  });
  dereferenceSymlinks(join(target, "node_modules"));
}

function isMachOBinary(target) {
  let fd;

  try {
    fd = openSync(target, "r");
    const header = Buffer.alloc(4);
    const bytesRead = readSync(fd, header, 0, header.length, 0);
    if (bytesRead < header.length) return false;
    return MACH_O_MAGICS.has(header.toString("hex"));
  } catch {
    return false;
  } finally {
    if (typeof fd === "number") {
      try {
        closeSync(fd);
      } catch {
        // Best effort cleanup.
      }
    }
  }
}

function collectSignableBinaries(dir, out = []) {
  if (!existsSync(dir)) return out;

  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let stat;

    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }

    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      collectSignableBinaries(full, out);
      continue;
    }

    const looksNative = entry.endsWith(".dylib") || entry.endsWith(".node") || entry.endsWith(".bare") || (stat.mode & 0o111) !== 0;
    if (!looksNative || !isMachOBinary(full)) continue;

    out.push({ path: full, mode: stat.mode });
  }

  return out;
}

function signTarget(target, identity, entitlements, localTest) {
  const args = ["--force", "--options", "runtime"];
  args.push(localTest ? "--timestamp=none" : "--timestamp");
  args.push("--sign", identity);
  if (entitlements) {
    args.push("--entitlements", entitlements);
  }
  args.push(target);

  for (let attempt = 1; ; attempt++) {
    try {
      execFileSync("codesign", args, { stdio: ["ignore", "inherit", "pipe"] });
      return;
    } catch (error) {
      // Retry transient Apple timestamp failures without ever disabling timestamps.
      if (localTest || attempt >= 3 || !/timestamp/i.test(String(error.stderr))) throw error;
      console.warn(`Retrying Apple timestamp for ${target} (attempt ${attempt + 1})`);
    }
  }
}

export default async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;

  const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const appServerPath = join(appPath, "Contents", "Resources", "app-server");
  const inheritedEntitlements = join(
    context.packager.info.buildResourcesDir,
    "entitlements.mac.inherit.plist",
  );
  const signingIdentity = (
    process.env.APPLE_CODESIGN_IDENTITY?.trim() ||
    process.env.CSC_NAME?.trim() ||
    ""
  );

  if (!signingIdentity) {
    throw new Error("staged macOS release signing requires APPLE_CODESIGN_IDENTITY or CSC_NAME.");
  }

  moveServer(context, appServerPath);
  stripBundleMetadata(appPath);

  const localTest = context.packager.appInfo.id === "com.paperclipai.app.localtest";
  if (!localTest) {
    signCopilot(join(appServerPath, "server"), file => signTarget(file, signingIdentity, undefined, false));
  }
  const signableBinaries = collectSignableBinaries(appServerPath).sort((left, right) => {
    const leftIsLibrary = left.path.endsWith(".dylib") || left.path.endsWith(".node") || left.path.endsWith(".bare");
    const rightIsLibrary = right.path.endsWith(".dylib") || right.path.endsWith(".node") || right.path.endsWith(".bare");
    if (leftIsLibrary !== rightIsLibrary) return leftIsLibrary ? -1 : 1;

    const leftDepth = left.path.split("/").length;
    const rightDepth = right.path.split("/").length;
    return rightDepth - leftDepth;
  });

  for (const { path: target, mode } of signableBinaries) {
    // The complete Copilot tree was already verified and sealed above.
    if (target.startsWith(join(appServerPath, "server/provider-assets/copilot") + "/")) continue;
    if (isClaudeBinary(target)) continue;
    const isLibrary = target.endsWith(".dylib") || target.endsWith(".node") || target.endsWith(".bare");
    const needsEntitlements = !isLibrary && (mode & 0o111) !== 0;
    signTarget(target, signingIdentity, needsEntitlements ? inheritedEntitlements : undefined,
      context.packager.appInfo.id === "com.paperclipai.app.localtest");
  }
}
