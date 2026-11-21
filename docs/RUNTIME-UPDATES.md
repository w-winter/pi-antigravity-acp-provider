# Runtime updates

The provider installs Google Antigravity ACP separately from the npm package. Managed installations default to automatic updates. Background checks reuse signed catalog and registry metadata for 24 hours. External executables selected through `AGY_ACP_BIN`, `~/.local/bin`, or `PATH` are never replaced.

## Trust model

The official ACP registry identifies Google's current release and download URLs, but it does not publish checksums. The provider therefore does not execute a registry artifact based on the registry URL alone.

`runtime-manifest.json` is an Ed25519-signed release catalog containing, per platform:

- the exact `dl.google.com` archive URL;
- archive SHA-256 and decoded byte size;
- the only two permitted archive member names and their exact sizes;
- launch arguments.

The installer verifies the signature using the public key embedded in the package, limits metadata response sizes, checks that the signed archive URL agrees with the official registry when both identify the same version, downloads into a private staging directory, enforces archive hash and size, rejects extra or unsafe ZIP members, and starts the extracted binary. It activates the immutable hash-named release only if ACP `initialize` reports protocol 1, agent name `antigravity-acp`, and the signed version. The prior release remains available while the `current` pointer changes atomically.

This follows the important installation properties used by T3 Code's open-source Antigravity integration: immutable hash-addressed releases, exact archive/member sizes, strict extraction, pre-activation ACP validation, and a separate active pointer. T3 Code also pins reviewed release metadata rather than blindly executing the newest registry URL.

## Modes

```text
/antigravity-acp updates automatic
/antigravity-acp updates notify
/antigravity-acp updates manual
/antigravity-acp update
```

- `automatic` installs the newest eligible signed release before opening the next managed ACP process.
- `notify` reports eligible updates without installing them.
- `manual` leaves installation of updates to `/antigravity-acp update`.

On platforms with a runtime qualified for native history, managed installations require the signed release's version, platform, and archive SHA-256 to match a build tested with the native conversation store. Setup and explicit updates use the newest qualified release. When a newer signed release awaits qualification, Pi shows a notice once per version in every update mode, and `/antigravity-acp doctor` lists the pending version.

If no signed build qualifies, setup and updates report the blocker. The updater leaves a newer installed runtime in place, but setup refuses to start it if it's unqualified.

If the registry is unavailable, an eligible installed runtime remains usable. A first installation requires access to the official registry, but later checks may use cached registry metadata and the bundled or cached signed manifest. When the registry is newer than the signed catalog, setup and explicit updates can install the eligible signed release. Explicit updates report the newer registry version.

## Programmatic bootstrap during catalog lag

`checkAntigravityAcpUpdate(true)` reports `latestVersion` (upstream), `approvedVersion` (the eligible signed release), and `approvalPending` (upstream is newer than the signed catalog). It also reports `pendingVersion` when a newer signed build awaits native-history qualification. Bootstrap code can install `approvedVersion` even when `approvalPending` is true or `pendingVersion` is set.

```typescript
const status = await checkAntigravityAcpUpdate(true);
if (status.managed && status.updateAvailable) {
  // Rechecks metadata and installs only an approved release, even during catalog lag.
  await updateAntigravityAcpRuntime(onProgress);
}
```

Use `ensureAntigravityAcpReady(onProgress)` to prepare the runtime without forcing an update check. When automatic setup detects a newer signed release awaiting qualification, it returns `ready-with-pending-release` with the running and pending versions.

## Publishing new runtime metadata

The scheduled `update-runtime-manifest.yml` workflow checks the official registry daily. When it sees a new version, it downloads every platform archive, computes SHA-256 and decoded archive size, verifies the exact two-file layout, records member sizes, signs the updated catalog, tests signature verification, and commits only `runtime-manifest.json` on a dedicated automation branch. It opens a PR, explicitly dispatches CI on that branch, and merges only after both supported Node checks pass on the exact PR head through normal main-branch protection. It never pushes directly to main or bypasses checks. See [MAINTENANCE.md](MAINTENANCE.md) for permissions and safe publication checks.

The repository must define the Actions secret `ACP_RUNTIME_MANIFEST_PRIVATE_KEY` containing the Ed25519 private key corresponding to the public key in `src/acp/runtime-manifest.ts`. The private key must never be committed.

For a manual refresh:

```bash
npm run refresh:runtime-manifest
ACP_RUNTIME_MANIFEST_PRIVATE_KEY_PATH=/secure/path/runtime-manifest-private.pem \
  npm run sign:runtime-manifest
npx vitest run test/runtime-manifest.test.ts
```

Changing the signing key requires an npm provider release containing the replacement public key and a transition plan for installed clients.
