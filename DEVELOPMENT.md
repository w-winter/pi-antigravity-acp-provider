# pi-antigravity-acp-provider development

Notes for changing this fork: the rules the code keeps, how to test it, how to qualify a new `agy` release, and how to take changes from upstream. [README.md](README.md) describes the provider for users, and the documents under [`docs/`](#reference-documents) cover the protocol and storage details.

## Invariants

- **A conversation holds exactly what its receipt says.** The provider reuses a warm Antigravity conversation only when its latest receipt matches the selected Pi history (message count and digest) and the current instructions digest, and no prompt has run since that receipt without producing a new one. Anything else is planned again in `src/history-sync.ts`.
- **Copies never write to their source.** Sources are read through SQLite backup snapshots. A copy goes into a new conversation whose ID is claimed before anything writes to it, so returning to another branch finds that branch's history unchanged.
- **Historical tool calls never run again.** Imported calls carry the result Pi recorded or an explicit error that says no result was present.
- **Results reach a parked prompt only for the history it received.** `validateContinuation` requires the same prefix, the same assistant slice, one result per pending call, and then only user messages, which are steering. Anything else retires the parked prompt and rebuilds.
- **Check the context budget before sending.** `assertContextFits` checks every prompt and set of tool results. If the estimate exceeds the model's `contextWindow`, the provider reports a context overflow to Pi. Before passing calls to Pi or accepting a reply, check new native records for truncation and checkpoints. Neither permits a successful turn receipt.
- **The user's Antigravity configuration is never modified.** Each process gets a temporary Gemini home. The supervisor writes the MCP configuration, skill exclusions, hooks and any custom agent there. The skill exclusions apply only to workspace skills that Pi advertises.
- **The bridge token stays private.** Each process gets its own token. The provider writes it only to the temporary home's `mcp_config.json` (mode 0600) and removes it from the environment before `agy` starts.
- **Only the qualified binary runs.** `src/acp/cli-runtime.ts` accepts the installed `agy` only when its selection record and SHA-256 match `QUALIFIED_CLI_RELEASE`. A verified file is not hashed again until its identity changes.
- **`nativeTools` decides whether a custom agent runs.** Only `"none"` selects one. An unknown value fails the request instead of choosing an agent.

## Tests

```bash
npm run check          # typecheck and offline tests
npm run pack:check
npm run test:packed    # installs the packed tarball and loads it
npm run test:real-acp  # initializes the installed agy acp
npm run test:live      # sends a real authenticated prompt
npm run test:qualify   # live qualification: ACP behavior, branching, tool policy, steering, long tool calls
```

The offline tests drive scripted ACP agents in `test/fixtures/`. A global setup gives every offline run a throwaway `HOME`, so no test can change the developer's credentials or settings.

Live tests use the cached Antigravity sign-in. Set `PI_CODING_AGENT_DIR` to a test profile whose `antigravity-acp-provider/config.json` selects `"preferMcp"` or `"all"`. Set `GEMINI_HOME` to a temporary directory to keep test conversations separate from your own, and `PI_ANTIGRAVITY_LIVE_ARTIFACTS` to a directory where you want to keep the JSON report. The live tests use `gemini-helium-low`. One test continues a conversation on `claude-sonnet-5-5-low`; `-t '^(?!.*Claude)'` skips it.

`"blocked"` and `"none"` are experimental. Test them only with the offline fixtures in `npm run check`. The live suite rejects either mode before starting any tests and checks the mode again before each ACP launch, including during history reconstruction.

CI checks Node 22.19.0 and 24: typecheck, tests, packing, the packed install, and `npm audit --audit-level=moderate`. Live tests are opt-in and never run in CI.

## Supported versions

- Pi 1.11.x. Both Pi development packages are pinned together to 1.11.0. The host-provided Pi packages remain wildcard peers, following Pi's package contract.
- Node.js 22.19.0 and 24. Node declarations track the 24.x line; Node 26 declarations are excluded until that runtime is supported.
- ACP SDK 2.15.0 and ACP protocol 1, through the SDK's full-v1 `/unstable` entrypoint for draft usage and session lifecycle fields. See [ACP-SDK-MIGRATION.md](docs/ACP-SDK-MIGRATION.md).
- Google's `agy` CLI 1.6.4 on Apple silicon macOS, the release defined by `QUALIFIED_CLI_RELEASE`. See [RUNTIME-UPDATES.md](docs/RUNTIME-UPDATES.md).
- TypeScript 7.1.2. The multiprocess session-store tests bundle the implementation with esbuild, which avoids removed compiler APIs while keeping real lock contention between processes.

## Dependency updates

Pi's two packages are updated together. Pin ACP SDK updates exactly and keep the model-selection, usage, cancellation, permission and transport tests passing; SDK 2.x is still ACP protocol v1. Before committing an update, run `npm run check`, the packed install, and the full audit. An audit finding reports an advisory in a dependency. Whether the provider reaches the affected code needs checking separately. Do not use `npm audit fix --force` in place of compatibility work.

Pi 1.11.0 pins `semver` 7.8.5. The development install overrides it to 7.8.6 for [GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6). Remove the override when Pi pins a patched version. The override applies only to this repository, so update the Pi host separately.

## Qualifying an agy release

A release qualifies when all of these hold:

- Antigravity loads the conversations that the provider copies and imports.
- Both supported modes (`"preferMcp"` and `"all"`) expose Pi tools directly alongside the built-in tools. Switching from `"all"` to `"preferMcp"` adds the MCP preference note and retains the selected conversation.
- A large Pi tool list produces a warning that names the tools missing from the model request. Compare the warning with the last `gen_metadata` record. Include a workspace skill listed by Pi and one listed only by Antigravity to check that the model sees each once.
- Ask for a marker at the end of a user message longer than 192,000 bytes and another in a PDF. Check that the markers remain available after reopening and forking.
- The provider's context window stays below the release's compaction point.

Qualification runs on Apple silicon macOS with a signed-in account and uses real model turns.

1. Read the candidate's archive URL from Google's `agy` release manifest (the `LATEST_URL` in `src/acp/cli-runtime.ts`), download the archive, and compute its SHA-512 and the SHA-256 of its `antigravity` binary.
2. Put them in `QUALIFIED_CLI_RELEASE` with the version and a new `contractId`, then install the release with `/antigravity-acp update`.
3. Run `npm run check`, then run `npm run test:qualify` once with each supported profile (`"preferMcp"` and `"all"`). Check the reports for successful forks, `/tree` navigation, reopening, imports, steering, the 200-second tool call and the switch between supported modes. Investigate any missing tool declarations or unexpected history rebuilds.
4. Check the compaction limit in the conversation's `gen_metadata` table (field `1.9.10.4`). If it changes, test `agy acp` directly with `AGY_CLI_AUTO_COMPACT_OVERRIDE` set to the proposed limit. Grow the conversation until Antigravity writes a checkpoint (step type 23). In `src/models.ts`, set `AGY_COMPACTION_LIMIT` to the verified limit and `CONTEXT_WINDOW` below the largest request that kept the full history. On 1.6.2, Gemini Helium recorded a limit of 512,000 tokens by default and 786,432 with either `840000` or `786432` as the override. With `786432`, the last request before the checkpoint used 780,097 input tokens including cached input. On 1.6.4, short requests to Helium, Claude Sonnet 5.5 and Claude Opus 5.5 all recorded 786,432 with the provider's override. The provider reports 766,000 tokens to Pi.
5. Check the first new generation's fresh and cached input counts against `history-events.jsonl` on a multi-request turn. Reopen the same conversation and compare the system prompt and tool declarations. In an isolated test process with a reduced compaction limit, verify that a truncated import reports a context overflow before Pi executes a tool or accepts a reply.

Each conversation the provider creates records the contract it was written under, and the planner copies only from conversations of the active contract, so the first prompt of each session after a runtime change imports its selected history in full.

## Profiles

`PI_CODING_AGENT_DIR` selects the provider configuration, the native session catalogue and its receipts. Initial configuration migration copies only permission and update settings, preserves the source, and never overwrites an existing target. Sessions are not migrated. Antigravity's own credentials and managed runtime are shared across profiles, so every Pi profile uses the same Antigravity account.

## Syncing with upstream

The fork takes upstream changes by cherry-picking or reimplementing them, never by merging: upstream's history replay, steering, tool filtering and runtime differ from this fork's by design (see [Differences from upstream](README.md#differences-from-upstream)), so most upstream commits conflict with it. The reference commit in that section records the newest upstream commit already reviewed.

With `upstream` pointing at [zacbemis/pi-antigravity-acp-provider](https://github.com/zacbemis/pi-antigravity-acp-provider):

```bash
git fetch upstream
git log --reverse --format='%h %ad %s' --date=short <reference commit>..upstream/main
```

Sort each commit into one of these:

- **Cherry-pick** a change that applies to this fork's design. Use `git cherry-pick --no-commit <commit>`, resolve conflicts, adapt tests to this fork's interfaces, run `npm run check`, stage the files by path, and commit with `git commit -C <commit>` so the commit keeps upstream's message and author.
- **Reimplement** a change whose idea fits this fork but whose code conflicts with its design, in a commit of the fork's own.
- **Skip** a change that this fork already covers, that only affects upstream's standalone server, or that would undo a difference listed in the README. Release and dependency-bump commits are redone with `npm install` instead of cherry-picked.

Then update the reference commit and the lists in [Differences from upstream](README.md#differences-from-upstream), and add the changes to [CHANGELOG.md](CHANGELOG.md).

## Reference documents

| Document | Contents |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Processes, sessions, native history and branching, the context window, and the private Antigravity home |
| [docs/PROTOCOL-MAPPING.md](docs/PROTOCOL-MAPPING.md) | ACP-to-Pi event, content, stop-reason, usage, and tool mapping |
| [docs/AUTH-PERMISSIONS-SECURITY.md](docs/AUTH-PERMISSIONS-SECURITY.md) | Credentials, permission round trips, and the threat model |
| [docs/RUNTIME-UPDATES.md](docs/RUNTIME-UPDATES.md) | The provider's own `agy` runtime, its verification, update checks, and moving to a newer release |
| [docs/ACP-SDK-MIGRATION.md](docs/ACP-SDK-MIGRATION.md) | How the provider uses ACP SDK 2.x while negotiating ACP protocol v1 |
| [docs/plans/session-branching-native-contract-1.5.0.md](docs/plans/session-branching-native-contract-1.5.0.md) | Qualification record for the native conversation encodings that history reconstruction writes |
| [docs/releases/](docs/releases/) | Upstream release notes up to v0.1.21, from before the fork |
