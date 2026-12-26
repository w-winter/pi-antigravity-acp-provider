# Runtime updates

The provider runs its own copy of Google's `agy` CLI, separate from the npm package and from any `agy` you installed yourself. It runs one `agy` release: the release whose conversation storage, tool controls and compaction limit this version of the provider was tested against. `QUALIFIED_CLI_RELEASE` in `src/acp/cli-runtime.ts` defines it with the release version, platform, archive URL, archive SHA-512, binary SHA-256 and storage contract ID. The current release is 1.6.4 for Apple silicon macOS, the only supported platform.

Release qualification covers `"preferMcp"` and `"all"` with a signed-in account. `"blocked"` and `"none"` get offline tests only. See the [experimental mode warning](../README.md#antigravitys-built-in-tools) before choosing either one.

## Installation

Setup or the first prompt installs the qualified release. The installer checks the archive's SHA-512, extracts its single `antigravity` member into a private file and checks the binary's SHA-256. It publishes the verified binary at `~/.local/opt/pi-antigravity-acp/versions/<sha256>/agy`. The installer holds a lock during publication and atomically renames the selection record to `~/.local/opt/pi-antigravity-acp/selected-<contractId>.json`.

Each release uses a separate selection record. Existing Pi processes can continue using their pinned binary while a new process or `/reload` picks up the upgraded provider.

On first use and whenever the file changes, the provider checks the binary's SHA-256. It rejects malformed selection records and binaries that fail verification. Antigravity processes run with `AGY_CLI_DISABLE_AUTO_UPDATE=1`, so `agy` never replaces itself.

## Update checks

```text
/antigravity-acp updates automatic
/antigravity-acp updates notify
/antigravity-acp updates manual
/antigravity-acp update
```

The provider reads the release manifest that Google publishes for `agy`'s own updater, at most once a day unless an update command forces a check. A release newer than the qualified one is reported as pending and never installed, because the provider has not tested it. All modes start the check in the background when a session opens, so you can use Pi while the check runs. Pi shows one notice per pending release per process. If you close or reload the session before the check finishes, the next session can still show the notice. You can also see pending releases with `/antigravity-acp doctor`.

- `automatic` and `manual` check only at session start and when you run `/antigravity-acp update`. Turns make no update request, because the installed release is always the qualified one.
- `notify` also reports when the qualified release is not installed.

`/antigravity-acp update` forces a check and installs the qualified release if it is missing. If the manifest is unavailable, an installed qualified release keeps working. A first installation needs both the manifest and the download.

## Programmatic bootstrap

`ensureAntigravityAcpReady(onProgress)` runs before every turn. It returns `ready` at once when the qualified release is installed, and it remembers each verified executable for the life of the process, so it re-hashes the executable only after the file changes. When the release is missing, it reads the manifest, installs the release, and returns `ready-with-pending-release` with the running and pending versions if the manifest names a newer release. `checkAntigravityAcpUpdate(true)` reports `latestVersion` from Google's manifest, `approvedVersion` (the qualified release), `pendingVersion`, and whether an install is needed.

```typescript
const status = await checkAntigravityAcpUpdate(true);
if (status.updateAvailable) {
  // Installs only the qualified release.
  await updateAntigravityAcpRuntime(onProgress);
}
```

## Moving to a newer release

Supporting a newer `agy` release takes a provider change. Qualify the release as described in [DEVELOPMENT.md](../DEVELOPMENT.md#qualifying-an-agy-release), then update `QUALIFIED_CLI_RELEASE` with its version, archive URL, SHA-512, binary SHA-256 and a new contract ID. Each conversation the provider creates records the contract it was written under, and the planner copies history only from conversations of the active contract. After an update, the first prompt of each Pi session therefore imports its selected history in full.
