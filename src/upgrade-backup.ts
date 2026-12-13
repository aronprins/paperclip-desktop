import { createHash, randomUUID } from "node:crypto";
import { createReadStream, constants, promises as fs } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

type Options = {
  home: string;
  connections: string;
  version: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
};

async function stat(file: string) {
  try { return await fs.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function read(file: string) {
  return await stat(file) ? fs.readFile(file, "utf8") : "";
}

async function writeAtomic(file: string, value: string) {
  const temp = file + "." + randomUUID();
  await fs.writeFile(temp, value, { flag: "wx", mode: 0o600, flush: true });
  await fs.rename(temp, file);
}

// Include names, types and empty directories. Never follow workspace links
// outside the instance, or silently omit linked database/storage contents.
async function digest(root: string) {
  const hash = createHash("sha256");
  async function visit(relative: string): Promise<void> {
    const file = path.join(root, relative);
    const info = await fs.lstat(file);
    if (info.isDirectory()) {
      hash.update(JSON.stringify(["dir", relative]));
      for (const name of (await fs.readdir(file)).sort()) await visit(path.join(relative, name));
    } else if (info.isFile()) {
      const content = createHash("sha256");
      for await (const chunk of createReadStream(file)) content.update(chunk);
      hash.update(JSON.stringify(["file", relative, content.digest("hex")]));
    } else if (info.isSymbolicLink() && (
      /^(workspaces|projects)[/\\]/.test(relative) ||
      /^companies[/\\][^/\\]+[/\\](claude-prompt-cache|codex-home)[/\\]/.test(relative)
    )) {
      // Agent homes link to external caches and credentials. Preserve link
      // text, including broken links, without reading or deleting targets.
      hash.update(JSON.stringify(["link", relative, await fs.readlink(file)]));
    } else {
      throw new Error(`Cannot safely snapshot linked or special file: ${file}`);
    }
  }
  await visit("");
  return hash.digest("hex");
}

async function databaseId(instance: string) {
  const control = path.join(instance, "db/global/pg_control");
  if (!(await stat(control))) return null;
  const bytes = await fs.readFile(control);
  if (bytes.length < 8) throw new Error("Incomplete PostgreSQL control file");
  return bytes.subarray(0, 8).toString("hex");
}

async function requireStopped(instance: string) {
  if (await stat(path.join(instance, "db/postmaster.pid"))) {
    throw new Error("PostgreSQL may still be running. Quit other Paperclip processes and retry. No migration started.");
  }
}

async function checkLayout(options: Options, instance: string) {
  const configPath = path.join(instance, "config.json");
  const config = JSON.parse((await read(configPath)) || "{}");
  const env = { ...parseEnv(await read(path.join(options.cwd, ".env"))),
    ...parseEnv(await read(path.join(instance, ".env"))), ...options.env };
  if (env.DATABASE_URL || env.DATABASE_MIGRATION_URL || config.database?.mode === "postgres" ||
      env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN || env.PAPERCLIP_MANAGED_CONFIG !== undefined ||
      (env.PAPERCLIP_CONFIG && path.resolve(options.cwd, env.PAPERCLIP_CONFIG) !== configPath) ||
      (env.PAPERCLIP_STORAGE_PROVIDER ?? config.storage?.provider ?? "local_disk") !== "local_disk" ||
      (env.PAPERCLIP_SECRETS_PROVIDER ?? config.secrets?.provider ?? "local_encrypted") !== "local_encrypted" ||
      (env.PAPERCLIP_INSTANCE_ID && env.PAPERCLIP_INSTANCE_ID !== path.basename(instance))) {
    throw new Error("Custom database, storage or configuration detected. Desktop cannot verify this backup. No migration started.");
  }
  for (const [configured, expected] of [
    [config.database?.embeddedPostgresDataDir, "db"],
    [env.PAPERCLIP_STORAGE_LOCAL_DIR ?? config.storage?.localDisk?.baseDir, "data/storage"],
    [env.PAPERCLIP_SECRETS_MASTER_KEY_FILE ?? config.secrets?.localEncrypted?.keyFilePath, "secrets/master.key"],
  ]) {
    if (configured && path.resolve(options.cwd, configured) !== path.join(instance, expected)) {
      throw new Error(`Custom ${expected} path needs a separate backup. No migration started.`);
    }
  }
}

// A completion marker lives WITH the instance so restoring a pre-upgrade
// snapshot also rolls back the marker. Only a later launch can offer cleanup.
export async function prepareUpgrade(options: Options) {
  const id = options.env.PAPERCLIP_INSTANCE_ID?.trim() || "default";
  if (!/^[\w-]+$/.test(id) || !/^\d+\.\d+\.\d+$/.test(options.version)) {
    throw new Error("Cannot determine the local instance or bundled server version.");
  }
  const instance = path.join(options.home, "instances", id);
  const marker = path.join(instance, ".desktop-server-version");
  const version = options.version;
  const backupRoot = path.join(options.home, "desktop-upgrades", id);
  const backup = path.join(backupRoot, version);
  const copy = path.join(backup, "instance");
  const profiles = path.join(backup, "connections.json");
  const manifest = path.join(backup, "verified.json");
  await checkLayout(options, instance);
  for (const directory of [path.dirname(instance), instance, path.dirname(backupRoot), backupRoot, backup]) {
    if ((await stat(directory))?.isSymbolicLink()) throw new Error(`Unsafe upgrade path: ${directory}`);
  }
  const originalId = await databaseId(instance);
  const previous = await read(marker);
  const completed = !!originalId && previous === version + ":" + originalId;
  const existing = !!(await stat(backup));
  if (!originalId && (previous || existing || await stat(path.join(instance, "db/PG_VERSION")))) {
    throw new Error("Existing database is missing or incomplete. Restore the instance before starting.");
  }
  if (previous && previous.split(":")[0].localeCompare(version, "en", { numeric: true }) > 0) {
    throw new Error("This instance was upgraded by a newer Paperclip server. Restore a compatible backup first.");
  }

  let reopened = false;
  async function checkBackup() {
    const saved = JSON.parse(await read(manifest));
    const expectedNames = saved.profiles ? "connections.json,instance,verified.json" : "instance,verified.json";
    if ((await fs.readdir(backup)).sort().join(",") !== expectedNames ||
        saved.id !== originalId || saved.version !== version || !originalId ||
        await databaseId(copy) !== originalId || await digest(copy) !== saved.sha256 ||
        (saved.profiles && await digest(profiles) !== saved.profiles)) {
      throw new Error(`Backup verification failed. Preserved at ${backup}`);
    }
  }

  if (!completed && existing) {
    await requireStopped(instance);
    await checkBackup(); // Never overwrite the original after a failed migration.
  } else if (!completed && await stat(instance) && (await fs.readdir(instance)).length) {
    await requireStopped(instance);
    if (!originalId) throw new Error("Found existing instance files without a database. Check the instance before upgrading.");
    await fs.mkdir(backupRoot, { recursive: true, mode: 0o700 });
    const staging = await fs.mkdtemp(path.join(backupRoot, ".partial-"));
    try {
      const sha256 = await digest(instance);
      await fs.cp(instance, path.join(staging, "instance"), {
        recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
      });
      const profileHash = await stat(options.connections) ? await digest(options.connections) : null;
      if (profileHash) await fs.copyFile(options.connections, path.join(staging, "connections.json"));
      if (sha256 !== await digest(path.join(staging, "instance")) || sha256 !== await digest(instance) ||
          (profileHash && profileHash !== await digest(path.join(staging, "connections.json")))) {
        throw new Error("Snapshot mismatch or instance changed during backup. No migration started.");
      }
      await requireStopped(instance);
      await writeAtomic(path.join(staging, "verified.json"), JSON.stringify({
        version, id: originalId, sha256, profiles: profileHash, created: new Date().toISOString(),
      }));
      await fs.rename(staging, backup);
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true });
      throw error;
    }
  }

  return {
    backup: existing || (!completed && originalId) ? backup : null,
    async healthy() {
      const current = await databaseId(instance);
      if (!current || (originalId && current !== originalId)) throw new Error("Cannot confirm database identity. Backup retained.");
      if (!completed) await writeAtomic(marker, version + ":" + current);
      reopened = completed && existing;
      return reopened;
    },
    async removeConfirmedBackup() {
      if (!reopened || await databaseId(instance) !== originalId || await read(marker) !== previous) {
        throw new Error("The instance has changed. Backup retained.");
      }
      await checkBackup();
      const deleting = path.join(backupRoot, ".removing-" + randomUUID());
      await fs.rename(backup, deleting);
      await fs.rm(deleting, { recursive: true });
    },
  };
}


// Recovery is intentionally side-by-side. Never merge into or replace a live database.
export async function restoreUpgrade(backup: string, destination: string) {
  const instanceId = path.basename(path.dirname(backup));
  const saved = JSON.parse(await read(path.join(backup, "verified.json")));
  if (!/^[\w-]+$/.test(instanceId) || !saved.id || saved.version !== path.basename(backup)) {
    throw new Error("Unrecognized Desktop upgrade backup");
  }
  await fs.mkdir(destination, { mode: 0o700 });
  const target = path.join(destination, "instances", instanceId);
  await fs.cp(path.join(backup, "instance"), target, {
    recursive: true, verbatimSymlinks: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE,
  });
  if (await databaseId(target) !== saved.id || await digest(target) !== saved.sha256) {
    throw new Error("Restored data failed verification. Do not start it.");
  }
  if (saved.profiles) {
    const profiles = path.join(destination, "connections.json");
    await fs.copyFile(path.join(backup, "connections.json"), profiles, constants.COPYFILE_EXCL);
    if (await digest(profiles) !== saved.profiles) throw new Error("Restored profiles failed verification.");
  }
}
