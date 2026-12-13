// Run against an assembled server with its bundled Node. No existing instance is used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const server = realpathSync(resolve(process.argv[2]));
// Ask the bundled runner to validate its native provider without starting a
// provider session, contacting a remote service or supplying credentials.
const acpx = join(server, "dist/vendor/paperclip-runner/drivers/acpx");
const { QUALIFIED_ACPX_PROFILES } = await import(pathToFileURL(join(acpx, "qualified-profiles.js")));
const { verifyCopilotInstallation } = await import(pathToFileURL(join(acpx, "copilot-installation.js")));
const profile = QUALIFIED_ACPX_PROFILES.copilot;
const installation = await verifyCopilotInstallation(profile);
assert.equal(installation.commandDigest, profile.commandDigest);
console.log("Bundled Copilot installation verified");

const postgres = createRequire(join(server, "package.json"))("postgres");
const home = realpathSync(mkdtempSync(join(tmpdir(), "desktop-workspace-")));
const instance = join(home, "instances/default");
const pidFile = join(instance, "db/postmaster.pid");
let child, output, exited;

async function waitFor(check) {
  const end = Date.now() + 180000;
  do {
    if (child.exitCode !== null || child.signalCode) throw Error(`Server exited during recovery (code=${child.exitCode}, signal=${child.signalCode})`);
    if (check()) return;
    await delay(150);
  } while (Date.now() < end);
  throw Error("Workspace recovery timed out");
}

async function boot(seed) {
  output = "";
  child = spawn(process.execPath, ["--unhandled-rejections=strict", join(server, "dist/index.js")], {
    cwd: home, stdio: ["ignore", "pipe", "pipe"],
    env: {
      HOME: home, TMPDIR: home, USER: process.env.USER, LANG: "en_US.UTF-8",
      PATH: "/usr/bin:/bin", SHELL: "/bin/sh", NODE_ENV: "production", PORT: "47361",
      PAPERCLIP_HOME: home, PAPERCLIP_CONFIG: join(instance, "config.json"),
      PAPERCLIP_TEAMS_CATALOG_DIR: join(server, "node_modules/@paperclipai/teams-catalog"),
      PAPERCLIP_MIGRATION_AUTO_APPLY: "true", HEARTBEAT_SCHEDULER_ENABLED: "false",
    },
  });
  exited = once(child, "exit");
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  const ready = /Server startup recovery complete on (?:127\.0\.0\.1|localhost):(\d+)/;
  await waitFor(() => ready.test(output));
  const port = Number(readFileSync(pidFile, "utf8").split("\n")[3]);
  const sql = postgres({ host: "127.0.0.1", port, user: "paperclip", password: "paperclip", database: "paperclip", max: 1 });
  try {
    assert.equal(realpathSync((await sql`show data_directory`)[0].data_directory), join(instance, "db"));
    if (seed) {
      // Keep the insert pending across the child error event, even on a fast
      // runner. The trigger exists only in this disposable database.
      await sql`create function delay_workspace_insert() returns trigger language plpgsql as
        $$ begin perform pg_sleep(0.25); return new; end $$`;
      await sql`create trigger delay_workspace_insert before insert on workspace_runtime_services
        for each row execute function delay_workspace_insert()`;
      const [{ id: company }] = await sql`insert into companies (name,issue_prefix) values ('Recovery','RCV') returning id`;
      const [{ id: project }] = await sql`insert into projects (company_id,name) values (${company},'Recovery') returning id`;
      const metadata = { runtimeConfig: { desiredState: "running", workspaceRuntime: {
        commands: [{ name: "missing-directory", kind: "service", command: "/usr/bin/true" }],
      } } };
      await sql`insert into project_workspaces (company_id,project_id,name,cwd,metadata)
        values (${company},${project},'Recovery',${join(home, "absent")},${sql.json(metadata)})`;
    } else {
      await waitFor(() => /"restartFailed":1\b/.test(output));
      await delay(1000);
      const [service] = await sql`select status from workspace_runtime_services where service_name='missing-directory'`;
      assert.equal(service?.status, "stopped");
      const [workspace] = await sql`select metadata from project_workspaces where name='Recovery'`;
      assert.equal(workspace.metadata.runtimeConfig.desiredState, "running");
      const health = await fetch("http://127.0.0.1:" + output.match(ready)[1] + "/api/health", { signal: AbortSignal.timeout(5000) });
      assert.equal((await health.json()).status, "ok");
      console.log("Workspace start failed safely. Server healthy, autostart preference preserved.");
    }
  } finally { await sql.end(); }
}

async function stop() {
  if (child?.exitCode === null && !child.signalCode) child.kill("SIGTERM");
  await Promise.race([exited, delay(60000, null, { ref: false }).then(() => { throw Error("Shutdown timed out"); })]);
  for (let i = 0; existsSync(pidFile) && i < 100; i++) await delay(100);
  assert.ok(!existsSync(pidFile), "Database still running in " + home);
}
try {
  await boot(true);
  await stop();
  await boot(false);
} catch (error) {
  console.error(output.slice(-1800));
  throw error;
} finally {
  await stop();
  rmSync(home, { recursive: true, force: true });
}
