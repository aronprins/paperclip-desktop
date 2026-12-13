import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { prepareUpgrade, restoreUpgrade } from "../dist/upgrade-backup.js";

async function fixture(t) {
  const home = await fs.mkdtemp(join(os.tmpdir(), "desktop-upgrade-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const instance = join(home, "instances/default");
  const connections = join(home, "connections.json");
  const options = { home, connections, env: {}, version: "2026.1207.0", cwd: home };
  async function seed() {
    for (const file of ["db/global/pg_control", "db/base/row", "data/storage/SKILL.md", "secrets/master.key", "data/backups/manual.sql"]) {
      await fs.mkdir(join(instance, file, ".."), { recursive: true });
      await fs.writeFile(join(instance, file), "original " + file);
    }
    await fs.writeFile(connections, "profiles");
  }
  return { instance, options, seed };
}

test("fresh install starts empty and has no recovery copy to discard", async t => {
  const { options, seed } = await fixture(t);
  const first = await prepareUpgrade(options);
  assert.equal(first.backup, null);
  await seed();
  assert.equal(await first.healthy(), false);
  assert.equal((await prepareUpgrade(options)).backup, null);
});

test("failed migration retries preserve the original, cleanup requires a second launch and confirmation", async t => {
  const { instance, options, seed } = await fixture(t);
  await seed();
  const first = await prepareUpgrade(options);
  const copy = join(first.backup, "instance");
  await fs.writeFile(join(instance, "db/base/row"), "migrated");
  const retry = await prepareUpgrade(options);
  assert.equal(await fs.readFile(join(copy, "db/base/row"), "utf8"), "original db/base/row");
  assert.equal(await fs.readFile(join(first.backup, "connections.json"), "utf8"), "profiles");
  assert.equal(await retry.healthy(), false);
  await assert.rejects(retry.removeConfirmedBackup());
  const second = await prepareUpgrade(options);
  await assert.rejects(second.removeConfirmedBackup());
  assert.equal(await second.healthy(), true);
  const restored = join(options.home, "recovered");
  await restoreUpgrade(second.backup, restored);
  assert.equal(await fs.readFile(join(restored, "instances/default/db/base/row"), "utf8"), "original db/base/row");
  await assert.rejects(restoreUpgrade(second.backup, options.home), /EEXIST/);
  await fs.access(join(copy, "data/storage/SKILL.md"));
  await fs.access(join(copy, "secrets/master.key"));
  await second.removeConfirmedBackup();
  await assert.rejects(fs.access(copy));
  await fs.access(join(instance, "data/backups/manual.sql"));
  assert.equal(await fs.readFile(join(instance, "db/base/row"), "utf8"), "migrated");
  assert.equal((await prepareUpgrade(options)).backup, null);
  await assert.rejects(prepareUpgrade({ ...options, version: "2026.917.0" }), /newer/);
});

test("block live database, external data, linked storage and changed backup", async t => {
  const { instance, options, seed } = await fixture(t);
  await seed();
  const pid = join(instance, "db/postmaster.pid");
  await fs.writeFile(pid, "42");
  await assert.rejects(prepareUpgrade(options), /running/);
  await fs.unlink(pid);
  await assert.rejects(prepareUpgrade({ ...options, env: { DATABASE_URL: "external" } }), /Custom/);
  await fs.writeFile(join(instance, ".env"), "PAPERCLIP_STORAGE_PROVIDER=s3");
  await assert.rejects(prepareUpgrade(options), /Custom/);
  await fs.unlink(join(instance, ".env"));
  const link = join(instance, "data/storage/link");
  await fs.symlink(options.home, link);
  await assert.rejects(prepareUpgrade(options), /linked/);
  await fs.unlink(link);
  const staged = await prepareUpgrade(options);
  await fs.writeFile(join(staged.backup, "instance/db/base/row"), "corrupt");
  await assert.rejects(prepareUpgrade(options), /verification failed/);
  await fs.access(join(instance, "db/base/row"));
});

test("do not remove a changed backup directory or an unrelated manual backup", async t => {
  const { options, seed } = await fixture(t);
  await seed();
  const upgrade = await prepareUpgrade(options);
  await upgrade.healthy();
  const restart = await prepareUpgrade(options);
  await restart.healthy();
  const unrelated = join(restart.backup, "manual.sql");
  await fs.writeFile(unrelated, "user backup");
  await assert.rejects(restart.removeConfirmedBackup(), /verification failed/);
  assert.equal(await fs.readFile(unrelated, "utf8"), "user backup");
});

test("do not approve cleanup when the live database is missing or replaced", async t => {
  const { options, instance, seed } = await fixture(t);
  await seed();
  const first = await prepareUpgrade(options);
  await first.healthy();
  const next = await prepareUpgrade(options);
  const control = join(instance, "db/global/pg_control");
  await fs.writeFile(control, "different cluster");
  await assert.rejects(next.healthy(), /identity/);
  await assert.rejects(next.removeConfirmedBackup());
  await fs.unlink(control);
  await assert.rejects(prepareUpgrade(options), /missing/);
  await fs.access(join(first.backup, "verified.json"));
});

test("agent cache and credential links survive restore without following their targets", async t => {
  const { instance, options, seed } = await fixture(t);
  const { home } = options;
  await seed();
  const external = join(home, "outside");
  await fs.writeFile(external, "private");
  const links = [
    ["companies/abc/codex-home/auth.json", external],
    ["companies/abc/claude-prompt-cache/run/home/link", "../missing"],
  ];
  for (const [file, target] of links) {
    await fs.mkdir(join(instance, file, ".."), { recursive: true });
    await fs.symlink(target, join(instance, file));
  }
  const first = await prepareUpgrade(options);
  await first.healthy();
  await fs.writeFile(external, "new private value");
  const recovery = join(home, "recovery");
  await restoreUpgrade(first.backup, recovery);
  for (const [file, target] of links) {
    assert.equal(await fs.readlink(join(recovery, "instances/default", file)), target);
  }
  const next = await prepareUpgrade(options);
  await next.healthy();
  await next.removeConfirmedBackup();
  assert.equal(await fs.readFile(external, "utf8"), "new private value");
});
