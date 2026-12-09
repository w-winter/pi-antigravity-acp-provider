# Maintenance policy

## Supported versions

- Pi 1.7.x; both Pi development packages are pinned together to 1.7.0.
- Node.js 22.19.0 and 24 are checked in CI. Node declarations track the 24.x line.
- ACP SDK 2.12.0 / protocol 1 (not experimental ACP v2), using the full-v1 `/unstable` entrypoint for draft usage and session lifecycle fields. Both stable configuration selectors and older official Antigravity model APIs are supported and validated.
- Host-provided Pi packages remain wildcard peers and are not bundled, following Pi's package contract. The README's compatibility statement defines tested support.
- Google's `agy` CLI 1.5.27 on Apple silicon macOS, the release defined by `QUALIFIED_CLI_RELEASE`. See [RUNTIME-UPDATES.md](RUNTIME-UPDATES.md).

## Dependency updates

Dependabot runs weekly for npm and GitHub Actions. Pi updates are grouped to avoid mismatched `pi-ai` / `pi-coding-agent` versions. Compatible minor/patch updates are grouped; major updates require individual review.

Before merging, require the Node 22.19.0 and 24 checks: typecheck, tests, pack dry run, an isolated packed-install smoke test, and full `npm audit --audit-level=moderate`. Audit findings describe dependency advisories, not proof that the provider exposes every affected code path. Do not use `npm audit fix --force` as a substitute for compatibility work.

Pi 1.7.0 pins `cross-spawn` 7.0.6 and `minimatch` 11.0.3, which have advisories that Pi 1.8.0 fixes. The `cross-spawn` advisories affect only Windows. Its production copy comes through the MCP SDK, which spawns processes only in its stdio client. The provider runs only the SDK's HTTP server. The lockfile also selects patched `@hono/node-server` 2.1.6. These development dependencies do not patch a user's separately installed Pi host; keep the host's dependencies updated as well.

ACP SDK 2.x removes `ClientSideConnection`. The provider uses `client().onRequest(...).onNotification(...).connect(...)`, peer-context requests/notifications, and explicit SDK lifecycle shutdown. All protocol imports use `@agentclientprotocol/sdk/unstable` consistently because draft prompt usage and session lifecycle fields are not part of the default stable-only profile. This is still ACP v1, not draft v2; pin SDK updates and retain model-selection, usage, cancellation, permission and transport regression coverage. See [ACP-SDK-MIGRATION.md](ACP-SDK-MIGRATION.md).

TypeScript 7.0.2 is supported. The multiprocess session-store tests bundle the actual implementation with explicitly declared esbuild, avoiding removed compiler APIs while retaining independent process lock contention. Node 26 declarations are intentionally excluded until that runtime is supported.

## Qualifying an agy release

A release qualifies when all of these hold:

- Antigravity loads the conversations that the provider copies and imports.
- The tool controls behind `"nativeTools": "blocked"` and `"none"` still work, and Pi's tools are declared directly instead of through `call_mcp_tool`.
- The provider's context window stays below the release's compaction point.

Qualification runs on Apple silicon macOS with a signed-in account and uses real model turns.

1. Read the candidate's archive URL from Google's `agy` release manifest (the `LATEST_URL` in `src/acp/cli-runtime.ts`), download the archive, and compute its SHA-512 and the SHA-256 of its `antigravity` binary.
2. Put them in `QUALIFIED_CLI_RELEASE` with the version and a new `contractId`, then install the release with `/antigravity-acp update`.
3. Run `npm run check`, then `PI_ANTIGRAVITY_LIVE_ARTIFACTS=/absolute/output/directory npm run test:qualify` once each with `"nativeTools": "all"`, `"blocked"` and `"none"`. The tests read the provider configuration from `PI_CODING_AGENT_DIR`, so point it at a directory whose `antigravity-acp-provider/config.json` sets each value. These tests fork a conversation, alternate `/tree` branches, reopen both sessions, import compacted, other-provider, image and interrupted parallel history, continue a Gemini conversation on Claude, deliver steering with a parked tool result, hold a Pi tool call open for 200 seconds, and switch one conversation through all three `nativeTools` settings, checking each one's declared tools, prompt note and denied shell call. They use a temporary provider catalogue and delete every conversation they create. The output directory receives a JSON record of each turn. Fix any failing encoding in `src/acp/native-history.ts` and `src/acp/native-contract.ts`.
4. Check the compaction point. Each request record Antigravity writes to a conversation's `gen_metadata` table states the model's compaction limit, which is 512,000 tokens for Gemini 4 models in 1.5.27. If it changed, grow a conversation through `agy acp` in steps until Antigravity writes a checkpoint step (step type 23), and set `CONTEXT_WINDOW` in `src/models.ts` below the largest request that did not compact. In 1.5.27, a 500,277-token request did not compact and one of about 508,000 tokens did, so the window is 492,000.

Each conversation the provider creates records the contract it was written under, and the planner copies only from conversations of the active contract, so the first prompt of each session after a runtime change imports its selected history in full.

## Profiles

`PI_CODING_AGENT_DIR` selects provider configuration, the native session catalogue and its receipts. Initial configuration migration copies only permission/update settings, preserves the source, and never overwrites an existing target. Sessions are not migrated. Antigravity's own credentials and managed runtime are still shared; a Pi profile is not an Antigravity account sandbox.

## Release checklist

1. Merge changes only after both CI checks pass on the current main base.
2. Bump `package.json` and the lockfile together, update release notes, and merge the release PR.
3. Re-run checks, packed install, and full audit from a clean install. Exercise npm 12 packaging as well as the bundled npm CLI.
4. Create an annotated `v<version>` tag on that exact main commit and push it. The existing publish workflow uses npm trusted publishing/OIDC; do not introduce a long-lived npm token.
5. Verify the publish workflow, npm version, and GitHub release. Authenticated prompt/cancellation qualification is opt-in and must be explicitly requested; PR CI does not use real Google credentials.
