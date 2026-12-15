import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

function parts(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error(`Expected a stable version, received ${version}`);
  }
  return version.split(".").map(Number);
}

function compare(a, b) {
  const x = parts(a), y = parts(b);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

export function nextVersion(desktop, bundled, stable, reason = "") {
  const [year, day, patch] = parts(desktop);
  if (compare(stable, bundled) < 0) throw new Error("Upstream downgrade");
  if (stable === bundled && !reason.trim()) throw new Error("Already current. A Desktop fix needs a reason.");
  if (compare(stable, desktop) > 0) return stable;
  if (!stable.startsWith(`${year}.${day}.`)) throw new Error("Desktop downgrade");
  return `${year}.${day}.${patch + 1}`;
}

export function availableVersion(proposed, reason, taken) {
  let version = proposed;
  while (taken(version)) {
    if (!reason.trim()) throw new Error("Release tag already exists. Set DESKTOP_HOTFIX_REASON to skip occupied patches.");
    const [year, day, patch] = parts(version);
    version = [year, day, patch + 1].join(".");
  }
  return version;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: "utf8" }).trim();
  const tag = run("gh", "release", "view", "--json", "tagName", "--jq", ".tagName");
  const prev = JSON.parse(run("git", "show", `${tag}:package.json`));
  if (tag !== "v" + prev.version) throw new Error("Last release tag and package version disagree");
  const server = "@paperclipai/server";
  const stable = run("npm", "view", server, "version");
  const current = JSON.parse(readFileSync("package.json", "utf8"));
  const reason = process.env.DESKTOP_HOTFIX_REASON?.trim();
  const proposed = nextVersion(prev.version, prev.devDependencies[server], stable, reason);
  const version = availableVersion(proposed, reason, candidate =>
    run("git", "tag", "-l", "v" + candidate) ||
    run("git", "ls-remote", "--tags", "origin", "refs/tags/v" + candidate));
  console.log(`Proposed Desktop ${version}, Paperclip ${stable}`);
  if (current.version !== version || current.devDependencies[server] !== stable ||
      current.devDependencies["@paperclipai/teams-catalog"] !== stable || (version !== stable && !reason)) {
    throw new Error("Check Desktop, server and teams catalog pins. Set DESKTOP_HOTFIX_REASON for a mismatch.");
  }
}
