# Maintenance policy

## Supported versions

- Pi 1.5.x; both Pi development packages are pinned together to 1.5.2.
- Node.js 22.19.0 and 24 are checked in CI. Node declarations track the 24.x line.
- ACP SDK 2.6.0 / protocol 1 (not experimental ACP v2), using the full-v1 `/unstable` entrypoint for draft usage and session lifecycle fields. Both stable configuration selectors and older official Antigravity model APIs are supported and validated.
- Host-provided Pi packages remain wildcard peers and are not bundled, following Pi's package contract. The README's compatibility statement defines tested support.

## Dependency updates

Dependabot runs weekly for npm and GitHub Actions. Pi updates are grouped to avoid mismatched `pi-ai` / `pi-coding-agent` versions. Compatible minor/patch updates are grouped; major updates require individual review.

Before merging, require the Node 22.19.0 and 24 checks: typecheck, tests, pack dry run, an isolated packed-install smoke test, and full `npm audit --audit-level=moderate`. Audit findings describe dependency advisories, not proof that the provider exposes every affected code path. Do not use `npm audit fix --force` as a substitute for compatibility work.

Pi 1.5.2 pins patched Undici 8.12.3 and minimatch 11.0.3, so the former development-tree Undici override is no longer needed. The lockfile also selects patched `@hono/node-server` 2.1.6. These development dependencies do not patch a user's separately installed Pi host; keep the host's dependencies updated as well.

ACP SDK 2.x removes `ClientSideConnection`. The provider uses `client().onRequest(...).onNotification(...).connect(...)`, peer-context requests/notifications, and explicit SDK lifecycle shutdown. All protocol imports use `@agentclientprotocol/sdk/unstable` consistently because draft prompt usage and session lifecycle fields are not part of the default stable-only profile. This is still ACP v1, not draft v2; pin SDK updates and retain model-selection, usage, cancellation, permission and transport regression coverage. See [ACP-SDK-MIGRATION.md](ACP-SDK-MIGRATION.md).

TypeScript 7.0.2 is supported. The multiprocess session-store tests bundle the actual implementation with explicitly declared esbuild, avoiding removed compiler APIs while retaining independent process lock contention. Node 26 declarations are intentionally excluded until that runtime is supported.

## Native history qualification

Run the native history experiments on Apple silicon macOS with a pinned Antigravity ACP runtime and the descriptor set extracted from the same release. The qualification script uses `protobufjs` to inspect and encode fixture records and `ws` to connect to the native harness. Both are development dependencies.

```bash
PI_ANTIGRAVITY_NATIVE_ARTIFACTS=/absolute/path/to/an/existing/output-directory \
PI_ANTIGRAVITY_NATIVE_BIN_DIR=/absolute/path/to/the/runtime/install \
PI_ANTIGRAVITY_NATIVE_SCHEMA_DIR=/absolute/path/to/the/same/release/descriptor-export \
npm run test:native-history
```

Use an install directory containing both `agy_acp_server.par` and `localharness_external`. Supply a descriptor export with `source-manifest.json` and a `schemas/` directory of protobuf descriptor JSON files. The manifest's `version` selects the release, and the script checks both executables against that release's hashes in its `pinnedBinaries` table, then records the descriptor hashes in the run manifest. Add a release to that table with the hashes of the executables extracted from Google's signed archive.

Each run uses a synthetic home and workspace. The runtime sends model and tool requests to a loopback fixture and writes its state into the run directory. Check `assertions.json` for completed checks and any failure, and `model-requests.jsonl` and `tool-executions.jsonl` for the evidence. The parallel batch check compares an import already in call order with one whose results are put in call order during import.

The assistant import check verifies that text and attributed thinking retain their relative order, followed by tool calls and their paired results. See the [1.5.0 qualification record](plans/session-branching-native-contract-1.5.0.md) for the tested layouts.

The test bundles the provider's own importer and native store from `src/` with esbuild and runs them against the runtime after the fixture checks. Those final checks restore an import built by `importRecords` and `NativeHistoryStore`, and a copy of an ACP-created conversation plus an imported tail. A change to either module needs a passing run.

To qualify another runtime build, run the suite with that build's executables and descriptor export, fix any failing encoding, and add an entry to `QUALIFIED_RUNTIMES` in `src/acp/native-contract.ts` with the release version, platform key, signed archive SHA-256 and a new `contractId`. The updater installs only builds listed there. Each generation records the contract it was written under, and the planner copies only from generations of the active contract, so the first prompt of each session after a runtime change imports its selected history in full.

## Profiles

`PI_CODING_AGENT_DIR` selects provider configuration, the native session catalogue and its receipts. Initial configuration migration copies only permission/update settings, preserves the source, and never overwrites an existing target. Sessions are not migrated. Antigravity's own credentials and managed runtime are still shared; a Pi profile is not an Antigravity account sandbox.

## Release checklist

1. Merge changes only after both CI checks pass on the current main base.
2. Bump `package.json` and the lockfile together, update release notes, and merge the release PR.
3. Re-run checks, packed install, and full audit from a clean install. Exercise npm 12 packaging as well as the bundled npm CLI.
4. Create an annotated `v<version>` tag on that exact main commit and push it. The existing publish workflow uses npm trusted publishing/OIDC; do not introduce a long-lived npm token.
5. Verify the publish workflow, npm version, and GitHub release. Authenticated prompt/cancellation qualification is opt-in and must be explicitly requested; PR CI does not use real Google credentials.

## Protected runtime publication

The `main CI` ruleset requires a PR, an up-to-date base, successful `Check (22.19.0)` and `Check (24)` jobs from GitHub Actions, linear history, and no force pushes or deletion. No actor bypasses these rules. The older disabled `gitrules` ruleset remains unchanged.

The daily updater publishes only `runtime-manifest.json` on a unique automation branch. It opens a PR, refreshes its base, explicitly dispatches `ci.yml`, verifies both real CI jobs on that exact head, and squash-merges through normal protection. Bot-token PR workflows are held for approval under GitHub's current policy. A separate dispatch-only CI reporting job therefore records each actual validation job's result and URL on the exact tested commit; missing/failed jobs are never reported as successful. Failed checks leave the signed PR open for inspection; no fabricated passes or direct main pushes are used.

Repository Actions settings must allow GitHub Actions to create PRs. Default token permissions and validation-job tokens remain read-only. Only the updater grants `contents`, `pull-requests`, and `actions` write permissions; the dispatch-only reporting job has `statuses: write` and read access to Actions metadata. It never approves reviews and needs no PAT, installed app bypass, or auto-merge exemption. Signing keys are removed from runner temporary storage after signing.

Validate the bot path without new artifact downloads or a signing key:

```bash
gh workflow run update-runtime-manifest.yml -f publication_test=true
```

This changes only whitespace around the existing valid signed catalog, dispatches both checks, then closes the PR without changing main. To verify the complete protected merge path, also pass `-f merge_publication_test=true`; only whitespace changes, never the signature payload or approved runtime releases.
