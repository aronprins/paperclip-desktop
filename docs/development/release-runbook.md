# Desktop Release Runbook

This is the repeatable operator guide for shipping `paperclip-desktop`.

It documents the safe default stable release path now in use:

1. set the desktop version and pin the desired upstream Paperclip version
2. build signed staged macOS artifacts locally
3. verify both builds and smoke-test the host-native artifact locally
4. create or update a draft GitHub release and smoke-test the other architecture on native CI
5. submit the staged mac ZIPs to Apple notarization without waiting
6. monitor notarization status separately
7. staple the approved app bundles locally
8. repackage final notarized ZIP/DMG assets from the stapled apps
9. verify the final notarized outputs
10. smoke-test the final draft ZIPs natively and publish the verified draft in place after approval
11. verify public downloads, monitor issues and clean up local build files

This avoids:

- rebuilding a different app for notarization
- waiting on Apple during the main release path
- burning GitHub-hosted macOS minutes on long notarization waits
- accidental multi-platform release runs when only mac is needed
- exposing pre-notarized builds to auto-update users

## Current Release Model

Current state of the repo:

- `.github/workflows/release.yml` is manual-only
- a normal tag push no longer starts a release workflow
- macOS release packaging uses the staged flow in `scripts/release-macos-local.mjs`
- notarization submission is separate from the build
- notarization status checks are separate from submission
- `latest-mac.yml` is the mac auto-update activation switch and must only be published with the final notarized assets

Safe default policy for stable mac releases:

- do the mac build locally with the staged flow
- create a draft GitHub release for notarization staging
- do not publish `latest-mac.yml` before notarization is complete
- do not publish the GitHub release before the final notarized assets are uploaded
- treat any pre-notarization release assets as internal staging assets only
- use `scripts/publish-macos-release-assets.mjs` for mac GitHub release uploads so staging uploads cannot accidentally include `latest-mac.yml`

Manual workflows available in GitHub Actions:

- `Release Desktop`
- `Smoke Packaged macOS Release`
- `Submit macOS Release for Notarization`
- `Check macOS Notarization Status`

## Release Notes Style

For stable releases, use short user-friendly GitHub release notes rather than an internal changelog dump.

Default style:

- one short opening sentence about the release
- a `What’s new` section with the most user-visible changes
- the bundled upstream Paperclip version
- a short macOS trust/distribution note

Use plain language. Prefer user impact over implementation detail.

Recommended draft release notes template:

```md
Paperclip Desktop <DESKTOP_VERSION>

This release is being prepared for public launch.

What’s new:
- <user-facing improvement 1>
- <user-facing improvement 2>
- <user-facing improvement 3>

Bundled upstream Paperclip:
- <UPSTREAM_VERSION>

Status:
- macOS assets are signed and in notarization staging
```

Recommended final release notes template:

```md
Paperclip Desktop <DESKTOP_VERSION>

This release improves reliability and polish across the desktop app, with a safer and more stable update experience on macOS.

What’s new:
- <user-facing improvement 1>
- <user-facing improvement 2>
- <user-facing improvement 3>

Bundled upstream Paperclip:
- <UPSTREAM_VERSION>

macOS:
- Signed with Developer ID
- Notarized by Apple
- Stapled and repackaged from the approved notarized app bundles
```

Avoid:

- internal implementation details unless they matter to end users
- commit-by-commit summaries
- workflow or CI details
- mentioning draft or staging mechanics in the final public release notes

## Prerequisites

Local machine:

- macOS
- Xcode command line tools
- Node.js 24.11 or later and pnpm 9.15.4
- access to the Developer ID signing identity in Keychain
- access to the App Store Connect API key for notarization monitoring if checking locally

GitHub repository secrets:

- `APPLE_CODESIGN_IDENTITY`
- `APPLE_TEAM_ID`
- `MAC_CERTIFICATE_P12_BASE64`
- `MAC_CERTIFICATE_PASSWORD`
- `APPLE_API_KEY_ID`
- `APPLE_API_ISSUER`
- `APPLE_API_KEY_P8`

Local notarization profile setup, once per machine:

```bash
xcrun notarytool store-credentials paperclip-notary \
  --key /path/to/AuthKey_<KEY_ID>.p8 \
  --key-id <KEY_ID> \
  --issuer <ISSUER_UUID>
```

Validate that setup:

```bash
xcrun notarytool history --keychain-profile paperclip-notary
```

## Step 1: Set Desktop And Upstream Versions

Desktop follows the stable Paperclip server version. Check the last published Desktop tag and its package metadata, the npm stable channel, and local and remote tags with `pnpm release:check`. The command prints the proposed version and exits nonzero until the pins match. Fetch the previous release tag if it is missing locally. Review draft releases separately. Never replace an existing release tag.

- For the first aligned release, Desktop 3.2.15 upgrades directly to 2026.1207.0.
- For a Desktop-only hotfix, keep the same server and increment the Desktop patch. Set `DESKTOP_HOTFIX_REASON` and record it in the checklist. If an upstream patch would reuse that number, take the next free higher patch for Desktop and record the reason. Return to exact matching at the next upstream date.
- Always state the bundled Paperclip version in release notes. Avoid prerelease suffixes and build metadata for stable fixes. An intentional rollback requires a separate data recovery review.

Before building, check git status, the two tracked macOS entitlement files, icons, free space, signing identity, and current Apple agreements. Review upstream upgrade notes since the bundled version and check npm overrides against the production runtime. Check that the matching server UI and teams catalog exist. Recheck npm stable before building.

```bash
pnpm pkg set "version=<DESKTOP_VERSION>"
pnpm pkg set "devDependencies.@paperclipai/server=<UPSTREAM_VERSION>"
pnpm pkg set "devDependencies.@paperclipai/teams-catalog=<UPSTREAM_VERSION>"
pnpm install
pnpm install --frozen-lockfile
pnpm release:check
pnpm test:connections
pnpm test:release-safety
```

Check the lockfile for unexpected prereleases. The server preparation script uses a separate production npm install. Verify resolved versions and native assets in the built app.

### macOS updater size and provider checks

Keep each staged and final ZIP below 1,000,000,000 bytes. This is a conservative packaging budget. The 2026.1207.0 Intel client crashed twice while Squirrel buffered a 1,322,658,353-byte ZIP. Test the actual update on a private feed even when the size check passes.

The staging hook removes known obsolete platform packages left by npm underneath the bundled Claude and Codex wrappers. Both wrappers must resolve the server-pinned native versions. Preserve the qualified Anthropic signature and executable digest. Review new nested versions and digests before changing these checks. Keep PostgreSQL library aliases relative to the native library directory and include only the target CPU slice. Preserve remote Linux runner binaries.

If a draft already reserves the proposed tag, record the reason in the release checklist and set `DESKTOP_HOTFIX_REASON` to advance to the next unused patch. Keep the upstream pins unchanged for a packaging-only replacement.

### Copilot signing check

For production macOS builds, verify the upstream manifest and every file against the pinned platform digest before signing. Preserve GitHub's Developer ID on its signed components. Sign the bundled voice recorder, webview and ARM-only Foundry native modules with the Desktop identity and a secure timestamp. The staged runner and its sidecars use the resulting platform digest. The upstream manifest stays in the server directory for independent verification. Never edit npm-installed packages or the original prepared payload in place.

The release verifier checks the original and signed manifests, both signer identities, the packaged bytes and the architecture of the vendor tools. Native smoke tests also call the runner’s installation verifier. On an upstream change, review the new distribution and qualification metadata before updating the approved digests or file list.

### Local testing before staging

`pnpm release:mac:local -- --app-only` creates local test apps in `release/local-test` with a separate bundle identifier, no update checks and no release timestamps. Open only the native build. It uses a dedicated `Paperclip Local Test` folder under Application Support by default. Explicit isolated smoke paths take precedence. These apps must never be published. Build normal release artifacts afresh after testing.

### Existing user upgrade gate

Run the old packaged app with isolated Electron user data and Paperclip home. Set `PAPERCLIP_DESKTOP_REQUIRE_ISOLATED_DATA=1` and both absolute overrides. Seed a company, process agent, issue, skill with known file contents, and saved connection. Stop the app and confirm PostgreSQL has shut down. Launch the new app with the same overrides. Confirm the pre-migration snapshot, migration completion, rendered UI, session, catalogs, records, skill contents and a harmless local run. Restart and recheck. Verify a separate recovery copy with the old app. Test the actual updater transition using final signed builds and a controlled private feed before publishing.

The embedded server migrates automatically. Desktop snapshots the stopped instance under `PAPERCLIP_HOME/desktop-upgrades/<instance>/<target-server-version>` and includes connections.json when present. SHA-256 verification covers the instance tree, including PostgreSQL, local files, configuration, secrets and skill storage. Links inside projects, workspaces, company Claude prompt caches and Codex homes are preserved as links. External credential and cache targets are never copied or removed. External working copies and external storage need independent backups. Keep the snapshot private. Live databases, unsupported custom layouts and copy failures must stop the upgrade.

On a later healthy launch, keep the snapshot until the user confirms that the data works. Only the verified upgrade snapshot is eligible for cleanup. Never remove regular backups. During a failure, keep both the snapshot and the current data. Do not start an old binary on migrated data. Migration 0415 moves skill contents out of the database.

To recover, quit all writers, preserve the current data separately and restore into a new path on a trusted local volume with enough space.

```bash
pnpm build
node scripts/restore-upgrade.mjs "<backup-directory>" "<new-recovery-directory>"
```

The command refuses an existing destination. Use the verified new directory as both `PAPERCLIP_HOME` and `PAPERCLIP_DESKTOP_USER_DATA_DIR` with the original instance ID, isolation guard and previous compatible app. Check records and storage before deciding on a permanent recovery. Reconcile any work created since the snapshot separately.

## Step 2: Build Signed Staged macOS Artifacts Locally

Run the staged mac build locally:

```bash
pnpm release:mac:local:x64
pnpm release:mac:local:arm64
```

This produces:

- `release/local-macos/x64`
- `release/local-macos/arm64`

Expected outputs per arch:

- `.app`
- `.dmg`
- `.zip`
- `latest-mac.yml`
- `.blockmap`
- `verification-summary.json`
- `stage-manifest.json`

Verify the embedded upstream Paperclip version:

```bash
node -e "const p=require('./build/server-bundle/mac-x64/server/package.json'); console.log(p.version)"
node -e "const p=require('./build/server-bundle/mac-arm64/server/package.json'); console.log(p.version)"
```

Verify signing:

```bash
codesign -dvv 'release/local-macos/x64/mac/Paperclip Desktop.app'
codesign -dvv 'release/local-macos/arm64/mac-arm64/Paperclip Desktop.app'
```

The authority should be your `Developer ID Application` identity.

## Step 3: Verify Both Builds And Smoke-Test The Host-Native Artifact

Before anything is uploaded:

- confirm the upstream Paperclip version in both built payloads
- confirm the app version shown in both bundle metadata files matches `package.json`
- confirm signatures are valid on both architectures
- run the packaged-app smoke test against the exact `.app` bundle that matches the local Mac's native architecture

Use the smoke-test script instead of launching release candidates directly from Finder or a terminal:

```bash
uname -m

# Run this on an x86_64 Mac
pnpm smoke:mac:packaged -- --app 'release/local-macos/x64/mac/Paperclip Desktop.app'

# Run this on an arm64 Mac
pnpm smoke:mac:packaged -- --app 'release/local-macos/arm64/mac-arm64/Paperclip Desktop.app'
```

Do not treat Rosetta or another translation layer as native smoke coverage. A normal release machine only runs one of the two commands above; Step 4 uses a native GitHub-hosted runner for the other architecture.

The smoke test creates temporary `userData` and `PAPERCLIP_HOME` directories, sets `PAPERCLIP_DESKTOP_REQUIRE_ISOLATED_DATA=1`, sanitizes inherited Electron runtime flags, waits for server startup, checks the UI, `/api/health`, `/api/auth/get-session`, `/api/skills/catalog`, and `/api/teams/catalog`, and fails if the packaged app logs a production Paperclip data path.

The same command starts the bundled server twice in another disposable home. It seeds a workspace with autostart enabled and a missing working directory. Require one reported restart failure, a stopped service, an unchanged autostart preference and a healthy server. This covers the 2026.1207.0 race between process failure and database persistence.

When upgrading Paperclip, review the pinned hashes in `scripts/workspace-recovery.mjs`. Run `node scripts/smoke-workspace-recovery.mjs <unpatched-server-directory>` with the matching Node runtime. Remove the patch and its packaging checks once upstream handles the failure correctly. Keep the regression test.

Do not submit or publish until both architectures have passed this smoke test on matching native hardware, either locally or through the workflow in Step 4.

## Step 4: Create A Draft GitHub Release For Staging

Create and push the release tag before attempting the draft release upload:

```bash
git tag -a v<DESKTOP_VERSION> -m "v<DESKTOP_VERSION>"
git push origin v<DESKTOP_VERSION>
```

The mac release upload script creates the draft release with `gh release create --verify-tag`, so the tag must already exist on GitHub.

Prepare the release-asset bundle that uses the public updater-compatible file names:

```bash
node scripts/prepare-macos-release-assets.mjs \
  --input-root release/local-macos \
  --output-dir release/local-macos/release-assets
```

This produces one merged `latest-mac.yml` plus hyphenated asset names that match what `electron-updater` requests.

Create or update a draft GitHub release and upload only the staging-safe assets:

```bash
pnpm publish-release-assets:mac -- \
  --mode staging \
  --tag v<DESKTOP_VERSION> \
  --input-dir release/local-macos/release-assets \
  --notes-file /path/to/draft-notes.md
```

At this stage the release must remain a draft.

Do not upload `latest-mac.yml` yet.

Why:

- signed
- not yet notarized
- not safe for public auto-update discovery yet
- the notarization submit workflow only needs the ZIP assets from the draft release

`latest-mac.yml` is what makes mac auto-update discover the release. Publishing it too early can cause clients to download a signed but not-yet-notarized build.

### Smoke The Other Architecture On Native CI

After the draft ZIPs are uploaded, smoke-test the architecture that is unavailable on the local release machine. For example, from an `x86_64` release machine, dispatch the `arm64` smoke:

```bash
gh workflow run smoke-packaged-macos.yml \
  --ref v<DESKTOP_VERSION> \
  -f tag=v<DESKTOP_VERSION> \
  -f arch=arm64

gh run list --workflow 'Smoke Packaged macOS Release' --limit 1
gh run watch <RUN_ID> --interval 10
```

From an `arm64` release machine, use `-f arch=x64` instead. If neither architecture can be smoke-tested locally, dispatch the workflow once per architecture.

The workflow downloads the ZIP from the draft release, verifies that the runner architecture matches the requested build, extracts the packaged app, and runs the same isolated smoke-test script. Both architectures must have green native smoke evidence before notarization begins.

## Step 5: Submit To Apple Notarization Without Waiting

Preferred path:

- use the GitHub `Submit macOS Release for Notarization` workflow
- do not use `--wait`
- let Apple process asynchronously

Trigger it:

```bash
gh workflow run notarize-submit.yml --ref master -f tag=v<DESKTOP_VERSION>
```

Then inspect the run:

```bash
gh run list --workflow 'Submit macOS Release for Notarization' --limit 1
gh run watch <RUN_ID> --interval 10
```

This workflow:

- downloads the draft release ZIP assets
- submits `x64` and `arm64` ZIPs to Apple with `--no-wait`
- stores the Apple submission IDs as an artifact

Draft-release access is an intentional implementation detail in both this workflow and `smoke-packaged-macos.yml`. They enumerate releases through the GitHub Releases API, then download the matching assets by asset ID, and retain `contents: write` permission so the workflow token can access drafts. Do not replace that path with `gh release download <TAG>` or reduce the permission without testing against an actual draft release; the tag-based download path does not resolve draft releases in this staging flow.

## Step 6: Monitor Apple Status

There are two valid ways to monitor.

### Option A: monitor locally

This is preferred after your local `paperclip-notary` profile is stored.

Check each submission directly:

```bash
xcrun notarytool info <X64_SUBMISSION_ID> \
  --keychain-profile paperclip-notary \
  --output-format json

xcrun notarytool info <ARM64_SUBMISSION_ID> \
  --keychain-profile paperclip-notary \
  --output-format json
```

Example loop:

```bash
while true; do
  date
  xcrun notarytool info <X64_SUBMISSION_ID> --keychain-profile paperclip-notary --output-format json | jq '{id,status}'
  xcrun notarytool info <ARM64_SUBMISSION_ID> --keychain-profile paperclip-notary --output-format json | jq '{id,status}'
  sleep 3600
done
```

Stop the loop with `Ctrl+C`.

### Option B: monitor via GitHub workflow

If the local profile is unavailable, use the manual status workflow:

```bash
gh workflow run notarize-status.yml --ref master \
  -f x64_submission_id=<X64_SUBMISSION_ID> \
  -f arm64_submission_id=<ARM64_SUBMISSION_ID>
```

Then:

```bash
gh run list --workflow 'Check macOS Notarization Status' --limit 1
gh run watch <RUN_ID> --interval 10
```

Only use this when local monitoring is not available. Local monitoring is cheaper.

## Step 7: Staple The Approved App Bundles

Once both submissions show `Accepted`, staple the exact approved app bundles:

```bash
xcrun stapler staple -v 'release/local-macos/x64/mac/Paperclip Desktop.app'
xcrun stapler validate -v 'release/local-macos/x64/mac/Paperclip Desktop.app'

xcrun stapler staple -v 'release/local-macos/arm64/mac-arm64/Paperclip Desktop.app'
xcrun stapler validate -v 'release/local-macos/arm64/mac-arm64/Paperclip Desktop.app'
```

Do not rebuild before stapling. Staple the exact app bundles that correspond to the notarized ZIP submissions.

## Step 8: Repackage Final Notarized Assets

Build final distributables from the stapled apps:

```bash
rm -rf release/notarized-macos
mkdir -p release/notarized-macos

node scripts/repackage-prebuilt-macos.mjs \
  --app 'release/local-macos/x64/mac/Paperclip Desktop.app' \
  --arch x64 \
  --output-dir 'release/notarized-macos/x64'

node scripts/repackage-prebuilt-macos.mjs \
  --app 'release/local-macos/arm64/mac-arm64/Paperclip Desktop.app' \
  --arch arm64 \
  --output-dir 'release/notarized-macos/arm64'
```

Copy the stapled `.app` bundles into those final output directories so verification can inspect the full payload:

```bash
mkdir -p 'release/notarized-macos/x64/mac' 'release/notarized-macos/arm64/mac-arm64'
ditto 'release/local-macos/x64/mac/Paperclip Desktop.app' 'release/notarized-macos/x64/mac/Paperclip Desktop.app'
ditto 'release/local-macos/arm64/mac-arm64/Paperclip Desktop.app' 'release/notarized-macos/arm64/mac-arm64/Paperclip Desktop.app'
```

Prepare the updater-compatible notarized release bundle:

```bash
node scripts/prepare-macos-release-assets.mjs \
  --input-root release/notarized-macos \
  --output-dir release/notarized-macos/release-assets
```

### Automatic updates for stable releases

Keep the manifest private until Step 10. Omit `--staging-percentage` and confirm the merged `latest-mac.yml` has no `stagingPercentage` field. Publishing the approved stable draft as latest makes the update available to all eligible Macs. Desktop checks at startup and every four hours while running, downloads the update and prompts for a restart. No percentage changes or scheduled promotions are needed.

The three-day rollout for v2026.1207.0 is a one-time exception. Its automation must stop when complete, paused or superseded. Never carry it forward to another tag.

## Step 9: Verify The Final Notarized Outputs

Run the stapled verifier:

```bash
node scripts/verify-macos-release.mjs release/notarized-macos/x64 --require-stapled
node scripts/verify-macos-release.mjs release/notarized-macos/arm64 --require-stapled
```

Expected final output directories:

- `release/notarized-macos/x64`
- `release/notarized-macos/arm64`
- `release/notarized-macos/release-assets`

Expected final artifacts:

- `Paperclip Desktop-<DESKTOP_VERSION>.dmg`
- `Paperclip Desktop-<DESKTOP_VERSION>-mac.zip`
- `Paperclip Desktop-<DESKTOP_VERSION>-arm64.dmg`
- `Paperclip Desktop-<DESKTOP_VERSION>-arm64-mac.zip`
- `Paperclip-Desktop-<DESKTOP_VERSION>.dmg`
- `Paperclip-Desktop-<DESKTOP_VERSION>-mac.zip`
- `Paperclip-Desktop-<DESKTOP_VERSION>-arm64.dmg`
- `Paperclip-Desktop-<DESKTOP_VERSION>-arm64-mac.zip`
- `latest-mac.yml`
- `verification-summary.json`

## Step 10: Stage Final Assets, Smoke The Downloadable ZIPs, And Publish

Update the release notes to reflect notarization completion and replace the draft assets with the stapled versions, including `latest-mac.yml`. Keep the release as a draft during this upload:

```bash
pnpm publish-release-assets:mac -- \
  --mode final \
  --tag v<DESKTOP_VERSION> \
  --input-dir release/notarized-macos/release-assets \
  --notes-file /path/to/final-notes.md
```

Because the release is still a draft, uploading `latest-mac.yml` at this point does not expose the update publicly.

Extract and smoke-test the exact final ZIP for the local Mac's native architecture:

On an `x86_64` Mac:

```bash
FINAL_SMOKE_X64_DIR="$(mktemp -d)"
ditto -x -k 'release/notarized-macos/release-assets/Paperclip-Desktop-<DESKTOP_VERSION>-mac.zip' "$FINAL_SMOKE_X64_DIR"
pnpm smoke:mac:packaged -- --app "$FINAL_SMOKE_X64_DIR/Paperclip Desktop.app"
```

On an `arm64` Mac:

```bash
FINAL_SMOKE_ARM64_DIR="$(mktemp -d)"
ditto -x -k 'release/notarized-macos/release-assets/Paperclip-Desktop-<DESKTOP_VERSION>-arm64-mac.zip' "$FINAL_SMOKE_ARM64_DIR"
pnpm smoke:mac:packaged -- --app "$FINAL_SMOKE_ARM64_DIR/Paperclip Desktop.app"
```

Dispatch `smoke-packaged-macos.yml` again for the other architecture, using the same command as Step 4. The workflow now downloads the replaced, final ZIP from the draft release. Both final architectures must pass on native hardware.

### Publish the verified draft in place

Review open issues and recent comments against the pause criteria below. Confirm the tag points to the approved commit, the release is still a stable draft, the notes are final and both native tests passed. Save the final manifest and SHA-256 checksums outside the build tree. Compare all nine uploaded assets by name, upload state and SHA-256 digest with the local files, including both architectures’ ZIPs, DMGs and blockmaps. Check the manifest version, file sizes and SHA-512 hashes against those downloads. Stop on any discrepancy or missing digest.

After publication approval, publish the existing draft once. The upload helper uses `--clobber`, so rerunning it with `--publish` would replace the tested files.

```bash
gh release edit 'v<DESKTOP_VERSION>' --draft=false --latest --notes-file /path/to/final-notes.md
```

Set `OPERATOR_DIR` to an existing private directory for this version before running the checks. Confirm GitHub lists the expected tag as latest, public and stable. Compare all nine public asset digests again. Download the public updater feed without credentials and compare it byte for byte with the verified manifest. Keep the release URL, timestamp, checksums, feed, smoke results and Apple acceptance records in the private operator directory.

```bash
gh api repos/aronprins/paperclip-desktop/releases/latest --jq '{tag_name,draft,prerelease,assets:[.assets[]|{name,state,digest}]}'
curl -fsSL https://github.com/aronprins/paperclip-desktop/releases/latest/download/latest-mac.yml -o "${OPERATOR_DIR:?Set OPERATOR_DIR}/live-latest-mac.yml" && \
  cmp release/notarized-macos/release-assets/latest-mac.yml "$OPERATOR_DIR/live-latest-mac.yml"
```

If verification fails, retain the build files and investigate immediately.

## Step 11: Monitor Issues And Decide When To Pause

Check [GitHub issues](https://github.com/aronprins/paperclip-desktop/issues) before publication and every four hours afterward. The ongoing monitor is read-only. Check that it is enabled and succeeding. If unavailable, review manually from the last successful check, including reopened or closed reports and new comments on older issues. Record affected versions, architecture, severity and links. Treat a failed check as a gap in coverage.

- Hold publication for credible data loss, failed backup or migration, a security regression, broken update or startup, or a serious login or agent failure. Escalate immediately even if only one user reports data loss. Triage minor or unrelated issues separately.
- After publication, alert the operator immediately for the same problems. With operator approval, suspend new update discovery by saving and withdrawing the affected release’s `latest-mac.yml`. Verify the public feed no longer offers the affected version. Manual downloads and already downloaded updates can still be used. Warn users when needed.
- Preserve current data and backups. Never automatically downgrade migrated instances. Resume only after the cause is understood, the fix and recovery path pass isolated checks on affected systems, and the operator approves. Publish a higher fixed version if binaries changed.

## Step 12: Clean Up Local Release Files

After public verification, record free space with `df -h .` and inspect release directories with `du -sh release/*`. Retain the private operator evidence. Eject test disk images and quit test processes. Remove only this release’s confirmed duplicate build outputs, downloaded archives, temporary extraction directories and disposable test binaries. Verify each test app’s path, bundle identifier and version before removal.

Keep installed production apps, user and rehearsal data, Paperclip homes, external workspaces, credentials and all backups intact. Upgrade snapshot removal follows the separate user-confirmation process in Step 1. Leave uncertain files in place. Recheck free space and `git status --short`, then record what was removed and any outstanding issues.

## Optional: Run The Build Workflow Manually For Verification Only

If you want GitHub to build artifacts manually instead of local packaging, use the workflow for verification builds only.

For stable mac releases, do not use `Release Desktop` against a version tag before final notarized assets are ready. If you run it with `ref=v<DESKTOP_VERSION>`, the workflow can publish release assets too early.

Safe uses:

Mac only:

```bash
gh workflow run release.yml --ref master -f ref=<NON_TAG_REF> -f platforms=mac
```

Windows only:

```bash
gh workflow run release.yml --ref master -f ref=<NON_TAG_REF> -f platforms=windows
```

Linux only:

```bash
gh workflow run release.yml --ref master -f ref=<NON_TAG_REF> -f platforms=linux
```

All platforms:

```bash
gh workflow run release.yml --ref master -f ref=<NON_TAG_REF> -f platforms=all
```

Important:

- nothing auto-runs on tag push anymore
- manual invocation is required
- use non-tag refs for verification-only builds
- stable mac releases should follow the draft-release flow in this runbook instead of tag-publishing from the workflow
- the workflow no longer publishes when mac artifacts are included in the run

## Recommended Short Path For Mac-Only Releases

For the common case, use this order:

1. set the desktop version and upstream version
2. `pnpm release:mac:local:x64`
3. `pnpm release:mac:local:arm64`
4. smoke-test the exact host-native local `.app` bundle with `pnpm smoke:mac:packaged -- --app '<APP_PATH>'`
5. create and push `v<DESKTOP_VERSION>`
6. prepare `release/local-macos/release-assets`
7. create or update a draft release and upload ZIP/DMG assets only
8. smoke-test the other architecture with `smoke-packaged-macos.yml` on a native runner
9. submit ZIPs for notarization asynchronously
10. monitor until both are `Accepted`
11. staple the exact local `.app` bundles
12. repackage notarized ZIP/DMG
13. prepare and verify the final merged mac updater bundle without a percentage limit
14. upload final assets including `latest-mac.yml` while keeping the release as a draft
15. smoke-test the exact final ZIPs on native hardware, locally for the host architecture and in CI for the other
16. verify all nine draft digests, obtain approval and publish the existing draft in place
17. verify the live feed and public digests, check issue monitoring and clean up local builds

## Guardrails

- Do not re-enable automatic tag-triggered release runs unless there is a clear reason.
- Do not wait on notarization in the main release path.
- Do not notarize both the app and the DMG in separate passes.
- Do not rebuild a different app for notarization replacement.
- Do not staple a rebuilt app that is not the one Apple accepted.
- Do not publish macOS assets until `scripts/verify-macos-release.mjs` passes for each architecture; it verifies that packaged native Mach-O payloads match the bundled Node architecture, which catches cases like an arm64 app shipping an x64 `.node` binding.
- Do not publish macOS assets unless the verifier confirms `Contents/Resources/app-server/server/ui-dist/index.html` is present; missing UI assets make the server boot in API-only mode and Electron shows a 404 error page.
- Do not publish `latest-mac.yml` until the stapled outputs have passed local verification.
- Do not begin notarization until both staged architectures have passed smoke testing on matching native hardware.
- Do not publish until both final downloadable ZIPs have passed smoke testing on matching native hardware.
- Do not publish a stable GitHub release before the final notarized assets are uploaded.
- Do not use a public release plus `latest-mac.yml` as a staging mechanism.
- Do not run `Release Desktop` against a stable version tag unless you intentionally want it to publish final release assets.
- Do not schedule percentage increases for new releases.
- Do not launch packaged release candidates directly against normal app data. Use `scripts/smoke-test-packaged-macos.mjs`, which requires isolated `userData` and `PAPERCLIP_HOME` paths.
- Do not replace the draft-asset API download in the smoke or notarization workflows with `gh release download <TAG>` unless the replacement is proven against a draft release.

## File References

Primary scripts and workflows:

- `.github/workflows/release.yml`
- `.github/workflows/smoke-packaged-macos.yml`
- `.github/workflows/notarize-submit.yml`
- `.github/workflows/notarize-status.yml`
- `scripts/release-macos-local.mjs`
- `scripts/repackage-prebuilt-macos.mjs`
- `scripts/prepare-macos-release-assets.mjs`
- `scripts/publish-macos-release-assets.mjs`
- `scripts/smoke-test-packaged-macos.mjs`
- `scripts/verify-macos-release.mjs`

Background docs:

- `docs/development/macos-staged-release.md`
- `docs/development/release-automation-log.md`
