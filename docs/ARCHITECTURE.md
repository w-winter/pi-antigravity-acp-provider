# Proposed architecture

Status: **proposed**, to be validated by Milestone 0 against the exact bundled CLI.

## 1. Design principles

1. **Pi-facing and ACP-facing state machines are separate.** The event mapper is the only translation layer.
2. **One owner of conversation history.** Track what the live ACP session has seen.
3. **Capabilities are earned, not assumed.** Advertise only implemented ACP client features and gate optional behavior on handshake responses.
4. **Every async resource has one owner and one teardown path.** Processes, RPCs, timers, permission requests, MCP calls, and listeners are generation-scoped.
5. **Safe failure beats transparent magic.** Deny permission, reconstruct context, or restart rather than guess.
6. **Bundle public entry points; never import Gemini internals.** The child process is the compatibility boundary.

## 2. Proposed repository/module layout

```text
extensions/
  index.ts                    # minimal Pi registration + lifecycle wiring
src/
  provider.ts                 # complete pi-ai Provider factory
  models.ts                   # fallback catalog + ACP projection
  auth.ts                     # Pi /login adapter to ACP authenticate
  stream/
    stream.ts                 # required Provider.stream adapter; delegates to shared coordinator
    stream-simple.ts          # Pi call coordinator used by both provider entry points
    pi-events.ts              # balanced content-block writer
    context.ts                # latest input, reconstruction, delta/watermark
    usage.ts                  # quota parser and cost policy
  acp/
    driver.ts                 # typed turn API, queues, prompt continuation
    connection.ts             # official SDK adapter + request deadlines
    process.ts                # bundled entry resolution/spawn/kill tree
    events.ts                 # SessionUpdate -> typed activities
    capabilities.ts           # negotiated feature helpers
    errors.ts                 # redacted typed failures
  sessions/
    manager.ts                # Pi session bindings and process generations
    store.ts                  # optional atomic binding metadata cache
  permissions/
    broker.ts                 # parked permission requests
    tool.ts                   # registered Pi confirmation tool
    policy.ts                 # explicit headless/session policy
  mcp/                        # required for Pi/marketplace tool interoperability before 1.0
    server.ts                 # expose active compatible Pi tools
    round-trips.ts            # parked Pi tool execution
  diagnostics/
    command.ts                # /antigravity-acp doctor/status
    snapshot.ts               # redacted runtime state
  lifecycle.ts                # one idempotent shutdown coordinator
test/
  fake-agent.ts               # programmable ACP subprocess
  fixtures/                   # captured/redacted protocol frames
  integration/                # bundled real CLI tests
scripts/
  smoke-packed.mjs            # install tarball into isolated PI_CODING_AGENT_DIR
```

The extension entry must contain no transport or protocol logic. It creates one runtime, registers the provider and permission/diagnostic command, and hooks `session_shutdown`/reload disposal.

## 3. Runtime component model

### Provider

A complete provider has:

- id `antigravity-acp`, name `Google Antigravity (ACP)`;
- ambient/API-key auth adapter;
- synchronous fallback models;
- `refreshModels` that obtains and publishes an authenticated ACP catalog;
- shared `stream`/`streamSimple` implementation;
- no network `baseUrl` because requests go to a local child.

Use the custom API id `antigravity-acp`. Model ids should equal ACP `modelId` unless collision/normalization forces an encoding. Names come from ACP. Store the upstream id separately only if Pi ids must be transformed.

### Runtime/session manager

The manager owns processes and bindings:

```ts
interface Binding {
  piSessionId: string;
  cwd: string;
  processGeneration: number;
  acpSessionId: string;
  effectiveModelId: string;
  modeId?: string;
  messageWatermark: number;
  prefixFingerprint: string;
  initializedContextHash?: string;
  state: "idle" | "prompting" | "awaiting-permission" | "dead";
}
```

A binding queue serializes user prompts and continuations. Never key solely by cwd. If Pi omits `sessionId` or sends `cacheRetention: "none"` (a one-off request such as a compaction summary), create an ephemeral binding scoped to the runtime call chain; do not share arbitrary conversations by cwd.

The v1 implementation uses one process per active binding for isolation and simple cancellation. Catalog discovery uses a separate process that closes after publication. A later measured optimization may multiplex sessions only if Gemini CLI demonstrates correct concurrent routing. A bounded pool (for example 2–4 live binding processes) and idle eviction prevents unbounded growth.

### ACP process/connection

Resolve the installed package entry once using ESM module resolution. Launch through a small packaged supervisor/watchdog rather than detaching Gemini directly:

```text
command: process.execPath
args: [resolvedSupervisorEntry, resolvedGeminiEntry, "--acp"]
stdio: ["pipe", "pipe", "pipe"]
shell: false
windowsHide: true
detached: true on POSIX only for a dedicated killable process group
```

The supervisor transparently forwards ACP stdio, spawns Gemini without a shell, records the original Pi parent PID/IPC channel, and kills its whole child group if Pi disappears. Normal teardown signals the dedicated group. On Windows use a tested Job Object/tree-kill implementation. Do not rely solely on ACP stdin EOF: a hung agent or descriptor-inheriting grandchild may prevent it. Packed smoke tests must kill the Pi-side parent abruptly and verify the watchdog, agent, and tool grandchildren disappear. If a reliable watchdog/tree strategy is unavailable on a platform, that platform is unsupported rather than knowingly leaking detached processes.

The provider launches its own verified `agy` binary (src/acp/antigravity.ts, src/acp/cli-runtime.ts) as `agy acp --process-per-session --app-data-dir pi-antigravity-acp --include-default-customizations=false --disable-telemetry`, through the supervisor in `--cli` mode. The supervisor adds `--gemini-dir` with a temporary Gemini directory, `--agent pi-client` under `"nativeTools": "none"` (see section 9), and `--dangerously-skip-permissions` when the provider's permission mode is `yolo`. ACP's `default` and `accept-edits` modes carry the provider's `default` and `auto_edit` modes. A `yolo` process stays in ACP `default`, so switching to or from `yolo` needs a new process (src/acp/cli-policy.ts).

Attach `error`, `exit`, and stream listeners before awaiting anything. Keep stdout exclusively for ACP frames and stderr as a bounded, redacted diagnostic ring. The SDK adapter owns one connection and all in-flight RPC promises.

Recommended deadlines (configuration may tune within safe bounds):

| Operation | Initial default |
|---|---:|
| Spawn + initialize | 30 s |
| Authenticate | 180 s; user interaction aware |
| Session new/model/mode | 30 s |
| Prompt idle | 120 s excluding active permission UI |
| Prompt overall | 10 min |
| Cancel grace | 1.5 s |
| SIGTERM → SIGKILL | 1 s |
| Idle process TTL | 10 min |

All deadline timers use `unref` where possible. User login and permission UI have explicit cancellation rather than an invisible fixed wall clock. While `binding.state === "awaiting-permission"`, pause prompt-idle and process-idle eviction timers; retain only the permission expiry and overall safety deadline. A late permission result for a dead generation is handled as a normal denied/failed continuation, never an unhandled rejection.

## 4. Startup and model publication

Do not spawn during extension load. `getModels()` immediately returns a conservative fallback catalog, including Gemini's `auto` alias and known stable ids validated for the pinned CLI. Mark image input according to pinned capabilities, reasoning only when thought output is supported, zero dollar costs, and conservative context/output metadata.

On explicit Pi model refresh, after login, or lazy first use:

1. Acquire/start a catalog process.
2. Initialize and authenticate using the effective provider credential/ambient Gemini store.
3. Create a session with the standard agent under `~/.gemini/pi-antigravity-acp/utility-cwd/`. Model discovery, login, key verification and logout use that directory instead of the project.
4. Read `models.availableModels/currentModelId`.
5. Validate ids/names and project into Pi models.
6. Publish an atomic cached catalog with CLI version and timestamp.
7. Close the dedicated catalog process; never bind its probe session or process to chat in v1.

If refresh fails, retain the previous/fallback list and return a diagnostic. Do not erase a good cache.

## 5. Turn flow

### New or rebuilt binding

```text
Pi streamSimple
  ├─ normalize context; split it into prior history and the live input (src/history.ts)
  ├─ reuse the warm binding if its native history holds exactly the prior history
  ├─ otherwise plan (src/history-sync.ts): new conversation, exact owned tip, or materialization
  ├─ materialize: copy a verified native prefix, import the remainder (src/acp/native-history.ts)
  ├─ start the authenticated loopback MCP bridge for active Pi tools
  ├─ create the process, which lists the bridge in its private mcp_config.json; initialize/authenticate
  ├─ session/new, or session/load or session/resume of the planned conversation
  ├─ confirm permission mode and model
  ├─ fail with a context overflow if the projected conversation exceeds the window (src/stream/context-budget.ts)
  ├─ session/prompt([instructions resource if the native history lacks them, media, live text])
  ├─ map concurrent updates to Pi events
  ├─ parse PromptResponse usage/stop
  └─ append a receipt once the reply completes with no undelivered calls; emit terminal event
```

When the selected history ends with assistant or tool-result messages and no parked prompt can take them, the live input is the bridge-authored text `Continue from the selected Pi history.` It starts new work, while the imported records remain inert history.

**Long user messages.** `agy` clips the text of one model-facing request at 192,000 bytes, including the opening `<USER_REQUEST>` tag and newline. `needsPromptImport` counts UTF-8 bytes after joining the text blocks and formatting any Pi instructions as an embedded resource. If the text would exceed the limit, the provider imports the user messages before sending the continuation. A user message that exceeds 191,985 bytes by itself becomes a `text/plain` attachment on the same user record. For oversized steering, the provider cancels the pending prompt and imports the completed tool results with the steering message.

### Warm binding

A warm binding is reused only when its last receipt matches the selected prior history (message count and history digest), the current instructions digest matches the one recorded with it, and no prompt has run since that receipt without producing a new one. Anything else goes through planning.

When a provider switch removes and restores Pi's `tools`, `rules` and `docs` sections, transcript replay can put them after custom sections. `currentSystemInstructions` restores their position after the preamble before rendering the text the provider hashes and sends. Custom sections keep their relative order.

### Context window

The provider sets `AGY_CLI_AUTO_COMPACT_OVERRIDE=786432` on each ACP child process and reports a 766,000-token window to Pi. Before `session/prompt` and before releasing tool or permission results, `assertContextFits` adds unmeasured input to the last measured context. Without a measurement, it starts with 17,000 tokens for the standard agent and the size of the Pi tool declarations. It counts text at three bytes per token, including visible imported thinking and fully qualified tool names. Estimates from native message records add five tokens per message, eleven more for a user message and 52 per tool call. A projection over the window produces a context overflow so Pi can compact and retry.

An estimate can miss an overflow. Before delivering Pi tool calls, requesting permission or accepting a final reply, the provider reads new `gen_metadata` rows since its last check and checks for checkpoint steps (type 23) since the turn began. A maximum-token truncation (field `1.9.10.2` equal to 2) or a checkpoint causes a `context_overflow` error. The provider records no successful receipt for that reply. A checkpoint also prevents resuming the conversation or copying a prefix that includes the checkpoint.

Pi checks the compaction threshold after tools finish and before the next assistant response. On `session_compact`, `retirePiSelection` cancels any prompt waiting for a tool or permission result. The next request uses Pi's compacted history. The provider records the new conversation's token count when `agy` reports it.

Measurements are `usage_update.used` values. Within a prompt, agy reports an inference's usage before it calls the tools that inference requested, so the latest update covers the history through the tool-call slice being answered. Each receipt stores the latest measurement and the number of Pi messages it covers. A materialized conversation inherits the measurement of the receipt it copies, which leaves only its imported messages to estimate.

For audio and video, the guard uses the duration from `ffprobe` and [Gemini's token estimates](https://ai.google.dev/gemini-api/docs/video-understanding): 32 tokens per second for audio and 300 for high-resolution video including audio. For PDFs, `qpdf --show-npages` supplies the page count.

### Permission continuation

When Gemini sends `session/request_permission`:

1. The ACP request stays pending in `PermissionBroker`.
2. Close any open Pi text/thinking block.
3. Emit a Pi `toolCall` for the registered `antigravity_acp_permission` tool and terminate this Pi stream with `toolUse`.
4. Pi executes the permission tool, which shows/selects the choices and returns a machine-readable selection.
5. Pi invokes the provider again with that `toolResult` in context.
6. Find the parked request by an unguessable call id, verify session/generation, resolve it with the offered ACP option id, and resume reading the same ACP prompt—do **not** send another `session/prompt`.
7. Continue until the Gemini prompt ends or another round trip is required.

The permission tool is registered with `exposure: "model-only"` and `defaultActive: false`. The extension declares it only while an `antigravity-acp` model is selected and the permission mode is not `yolo`, so other providers' turns never see it. It syncs the active tool set on session start, model selection and permission-mode changes, and edits `selectedTools` in `before_agent_start`. In `yolo`, Antigravity runs with `--dangerously-skip-permissions` and does not ask, so a permission request that arrives anyway is refused without a Pi tool call.

The binding's overall prompt deadline pauses only while Pi is actively collecting user permission. Abort resolves the ACP permission with `cancelled` and tears down as needed.

A provider restart cannot resume a parked request. The next request rebuilds the selected history, including any results Pi recorded, and none of the historical calls runs again.

## 6. History synchronization

Pi's selected history is authoritative. Antigravity stores each conversation in a SQLite database under `~/.gemini/pi-antigravity-acp/conversations/<id>.db`, and ACP can only append to one. The provider therefore never edits a conversation's earlier records. A different selected history gets a new conversation instead.

**Claims.** `HistoryClaims` (src/history.ts) gives each prefix of the normalized conversation a chained SHA-256 digest. The digest covers roles, order, user and assistant text, attached media, provider and model of assistant messages, tool call IDs, names and arguments, and tool result bodies, images and error flags. It excludes timestamps, usage, signatures and thinking text because display extensions rewrite those on every request.

**Catalogue and receipts.** `NativeSessionCatalog` (src/acp/session-store.ts) keeps `native-sessions.json`: one record per native conversation (a generation) with its owner, storage contract ID, copy source, model and last activity. Owners are a Pi session file, an in-memory Pi session, or an API caller's session ID and cwd. A copy of a Pi file with the same session ID is a different owner. Each generation has an append-only receipt log, `native-history/<id>.jsonl`. A receipt records that the conversation, at a given row count of its `steps`, `gen_metadata` and `executor_metadata` tables, held a given Pi prefix (count and digest) under given instructions, and the latest token measurement of that history (see Context window). The provider appends a receipt only after a prompt completes with every exposed call delivered, so a receipt never describes an unfinished turn.

**Planning.** `HistorySync.plan` collects receipts from generations related to the requesting owner: the same owner, the same Pi session ID, or a Pi ancestor. Ancestry follows the `parentSession` header of each session file, and for an in-memory fork, the parent session ID that `extensions/index.ts` captures at shutdown in a `WeakMap` keyed by the reused session manager. A receipt is a candidate when its digest matches the selected history at its count and its instructions match the current ones. Then:

1. Empty prior history uses `session/new`.
2. The provider can resume an owned conversation if its receipt covers the selected history exactly, its row counts match, its upload paths still work and the provider acquires the writer claim.
3. Otherwise the longest candidate whose boundary is within the source's copy limit is copied under a fresh UUID, and `importRecords` converts the remaining Pi messages into native records. With no candidate, every prior message is imported.
4. When the installed runtime does not verify against `QUALIFIED_CLI_RELEASE` (src/acp/cli-runtime.ts), steps 1 and 2 still work and step 3 fails with `history_unsupported`.

**Copying and import.** `NativeHistoryStore` reads sources through a SQLite backup snapshot and never opens them for writing. A copy rewrites the typed identity fields and relocates file references into the source's `brain/<source>/` directory: each file-backed MCP result and each file the model viewed there, such as the MCP tool schemas Antigravity writes for Pi's tools, is copied into `brain/<child>/` and its URI rewritten. User text, model text and thinking, tool arguments, results and viewed file content are historical content and keep any source ID unchanged. Any other occurrence of the source ID marks a reference the contract does not cover. The copy limit stops before such a step, before the first subagent spawn, and at zero for conversations with nested-trajectory tables, and the staged copy is checked again before publication. Imports write one record per user message, one per assistant message with text before calls, and one per result. A completed parallel batch lists its results in call order, followed by user messages Pi recorded inside the batch. A call without a selected result gets an `ERROR` result with `MISSING_RESULT_TEXT`. Orphan results, permission decisions and another provider's thinking become labeled text. `docs/plans/session-branching-native-contract-1.5.0.md` records the qualification evidence for each encoding on the standalone ACP server. `agy` 1.6.4 also stores a trajectory ID separate from the conversation ID, requires `PRAGMA user_version=1` in each database, and records the conversation ID in system-message recipients and output-file paths in generic tool results. Copies rewrite those as well. The live session-branching tests qualify the result.

**Uploads.** `agy` 1.6.4 records absolute paths in fields 5 and 25 of the user's `Media` record. The supervisor removes its temporary home when the process exits, but the original bytes remain in `brain/<conversation>/.user_uploaded/`. A conversation can resume in place when the upload still exists and its path points into the permanent store or the private directory that the supervisor will recreate. Other paths require a copy. `NativeHistoryStore` resolves references against the original conversation, copies each selected file once and rewrites the media paths in the copied steps and corresponding `gen_metadata` records. A missing file stops the copy before that step. Text that quotes a path stays intact.

Pi records `antigravity-acp:media` custom messages with a readable label and the original bytes in `details`. The `context_with_system` hook includes these bytes only on Antigravity requests. For `attach_media`, Pi queues the custom message after the tool result. The bridge sends the media through ACP steering because `agy` can omit audio returned as an MCP result. Imports encode the bytes inline in the user's message.

**Large tool results.** When preparing a model request, `agy acp` 1.5.30 clips inline MCP output at 49,152 UTF-8 bytes. The 37-byte error prefix counts toward that limit. For a result that would exceed it, `encodeBody` writes a short notice inline and attaches the complete text as `text/plain` before any images on the same tool result. `claimValue` marks oversized results in the history digest so the planner cannot reuse an earlier inline import across the cutoff. The context guard counts the original Pi text once.

**Writer claims.** `NativeWriterClaims` (src/acp/native-lease.ts) creates `pi-branching-claims/<id>.json` in the Antigravity data directory with an exclusive create before a process may write a conversation. Only the holder's nonce releases it, after that process exits. A claim is never reclaimed by age. A claimed conversation can still be copied, so after a crash it remains usable as a source.

**Continuations.** A tool or permission result reaches a parked prompt only when `validateContinuation` confirms the exact prior history, the exact assistant slice that issued the calls, and one result per pending call, followed only by user messages. Those are steering messages that Pi queued while the tools ran. `deliverContinuation` sends those messages as a second `session/prompt` on the same session while the MCP call is still open. `agy` ends the first request to acknowledge the new prompt. Only then does the provider return the tool results. The two requests share one watchdog and one turn receipt. The provider sums their token usage for cost reporting but uses the latest context measurement for compaction. Steering requires a pending Pi tool call. A rejected callback retires the parked prompt, and the request is planned like any other. While the prompt runs, a second copy of an already delivered callback fails with `history_conflict`. One-off requests (`cacheRetention: "none"`, `disableContinuation`, or no session ID) join only one-off parked prompts, never a persistent session's.

**Diagnostics.** The provider records history decisions and usage in `history-events.jsonl` beside its config. A `prompt` record includes the CLI version, idle time for the same conversation, and aggregate input and cache counters before Pi adjusts usage for context budgeting. `firstInput` and `firstCacheRead` come from the first new generation's `ModelUsageStats` (fields `1.4.2` and `1.4.5`). `nativeGenerations` counts new `gen_metadata` rows. `usageUpdates` counts positive ACP usage notifications, which can include an extra update on resume. `eviction` events distinguish idle timeouts from capacity pressure. `native-context-loss` events identify a native checkpoint or truncation.

After each completed turn with Pi tools, `checkToolDeclarations` compares the bridge's tool names with the last new `gen_metadata` record. It uses `mcp_pi-bridge_pi_` names to check the declarations and reports the original Pi names. Doctor shows missing declarations alongside schemas omitted by the bridge. A failed diagnostic read produces a warning in the history log and leaves the turn receipt intact.

The provider never reads the `sessions.json` written by 0.1.21 and earlier. Those records hold only a message count and fingerprint saved before native completion, and their conversations can begin with a Markdown recap of earlier history, so no receipt-grade evidence can match their records to Pi messages. Such sessions continue through a full import with the notice.

## 7. Process crash and session recovery

On unexpected exit:

- atomically mark all bindings on that generation dead;
- reject pending RPCs and permission/MCP brokers;
- suppress late events by checking generation;
- keep redacted exit code/signal/stderr tail;
- do not restart in a tight loop.

The next request is planned as in section 6. A conversation whose row counts still match its last receipt is restored with `session/load` or `session/resume`. One that crashed mid-turn has more rows than its receipt, so its verified prefix is copied into a new conversation instead. The crashed process's writer claim stays in place, which keeps the old conversation read-only.

## 8. Model switching

Before each new prompt, `resolveAcpModelId` combines Pi's model and reasoning level into an ACP model ID. If the session has a different model selected, `setModel` applies the requested ID before the provider sends the prompt. When the session has separate model and effort selectors, both must confirm the selection. A selection error stops the prompt.

`inspectPrompt` compares the active ACP model ID (`binding.modelId`) with each new generation during the context check. In `gen_metadata`, field `1.19` gives the response model. For Gemini 4 Neon, `ModelUsageStats.model` (field `1.4.1`) identifies the effort level. For other models, the provider reads the effort label from `model_display_name` (field `1.21`). The server's reasoning budget cannot be inferred from these fields.

The provider logs a `model-mismatch` event for every mismatch, including the native generation index, and warns the owning Pi session once per ACP turn. The `prompt` event records the last generation's `responseModel` and `recordedEffort`, plus `modelMismatches` and `unverifiedGenerations` for the whole turn. A missing response model or an undetermined effort for an otherwise matching tiered model counts as unverified.

## 9. Tool topology

### v1: Gemini-native loop

Gemini keeps core tools. ACP tool updates are display events, not Pi-executable calls. Permission requests use Pi's round trip. This avoids duplicate edits and avoids mutating user Gemini settings.

### 1.0 target: Pi tools over MCP

To satisfy first-class Pi tool and marketplace-extension compatibility, an in-process localhost MCP server advertises the active compatible `Context.tools` (excluding provider-internal tools) under an unambiguous `pi_` namespace. Start it before the agent process, which lists it in a private `mcp_config.json`; update its `tools/list` view from the current Pi context. Sanitize TypeBox schemas to Gemini's accepted function-schema subset and omit incompatible tools with bounded diagnostics rather than causing a model API 400.

Gemini core tools may coexist. The reconstruction/system instructions direct Gemini to prefer `pi_` workspace tools when an equivalent exists, but prose cannot enforce routing. The security boundary must be explicit: Pi `tool_call` hooks and marketplace policies govern bridged Pi tools only; Gemini-native tools execute in the child and are governed by Gemini's permission/policy system plus the ACP permission broker. M0 must probe a per-process, non-persistent policy for excluding overlapping native tools. Use it only when it preserves MCP visibility and never mutate global Gemini settings. If no safe exclusion exists, ship the dual-loop boundary prominently documented. If the bridge itself is not ready, releases remain beta.

The supervisor gives each `agy acp` process a temporary Gemini directory (src/acp/gemini-home.mjs) that links the user's `~/.gemini` except `mcp_config.json`, hooks, custom agents, and the global rules (`AGENTS.md`, `GEMINI.md`) and skills (`skills`, `skills.json`) in `config`. For skills that Pi lists from the project's `.agents/skills/` directories, the supervisor writes a private `skills.json` with directory suffixes to exclude. This keeps those summaries out of the 20,000-token customization budget shared with Pi tools. Workspace rules have a separate budget.

Antigravity embeds its Gemini directory path in the model's system prompt. For `session/new`, the provider reserves a random `homeId` before launch and records it in the catalogue because Antigravity assigns the conversation ID after launch. A provider-created copy already has its own UUID and uses that instead. The supervisor creates a new private directory at that path for each launch. If the path is occupied, the launch fails before the supervisor writes files or registers cleanup.

The runtime starts the bridge before the process, which passes the bridge's descriptor to the supervisor in `PI_ANTIGRAVITY_MCP_CONFIG`. From it, the supervisor writes the private `mcp_config.json` (mode 0600) and removes the variable from the agent's environment. Its `timeoutSeconds` is the connection's work-inactivity window. Antigravity holds a call to an MCP server sent with `session/new` to a fixed three-minute deadline, but it honors this timeout for servers from `mcp_config.json`. Antigravity loads a configured server's tools lazily, through a generic `call_mcp_tool`, unless each tool in `tools/list` carries `_meta["antigravity/alwaysLoad"]`, so the bridge sets it. Its tools are then declared as `mcp_pi-bridge_<tool>`, the names that history import writes. Sessions are created and restored with no ACP MCP servers.

`nativeTools` in `config.json` is read on each request and selects how the Antigravity process is configured. Under `"all"` and `"preferMcp"`, the supervisor selects no agent and writes no hook, so Antigravity runs its standard agent with its full toolset. `"preferMcp"` sends a `<tool_routing>` `systemPrompt.append` note generated from the bridge's projected tool names (`preferMcpNote`), so only tools the bridge offers are cited (including `codemode` when present). Under `"blocked"` and `"none"`, the supervisor writes a `PreToolUse` hook whose matcher, an RE2 expression with no lookahead, accepts every tool name that does not start with `mcp_`. The hook prints a `deny` decision with a reason the model reads. Antigravity runs user hooks fail-open, so a hook that fails to run would let the call through. Live checks on 1.5.27 confirmed denials of `run_command`, `write_file`, `read_file` and `search_web` under both `yolo` and default permission modes. `"blocked"` keeps Antigravity's standard agent, whose prompt still describes the built-in tools, so `antigravitySessionOptions` (src/acp/native-tools.ts) sends a `systemPrompt.append` note saying they are disabled on `session/new`, `session/load` and `session/resume`. Antigravity does not save either note, so every request sends it. `"none"` also writes a private `pi-client` agent definition, which `--agent pi-client` selects. It sets `excludeDefaultComponents: true` and has no `tools` key, because any `tools` key restores Antigravity's default components. Its prompt is the definition's one-line body, and it declares only Pi's tools plus `manage_task`, `list_resources` and `read_resource`, which the hook denies. Antigravity restores a loaded conversation's agent from the configuration stored in that conversation, so under `"none"` a materialized conversation receives the private agent's configuration, copied from a short bootstrap conversation that the provider then deletes. Only `"none"` runs a custom agent. Doctor reports which agent the current setting runs. The setting is part of the instructions digest, so changing it rebuilds the selected history into a new conversation, and a warm binding opened under another setting is not reused. A missing value means `"preferMcp"`. `loadConfig` rejects any other value rather than choosing an agent.

The MCP server parks calls rather than executing them internally. Requirements:

- unguessable bearer token and loopback binding;
- schemas converted losslessly or tools omitted;
- tool list refreshed per turn;
- no credentials exposed to Gemini;
- per-call timeout/abort/generation checks;
- explicit collision policy with Gemini core tool names;
- no `tools.core: []` workaround because of upstream #28361;
- compatibility tests proving Pi marketplace tools remain visible and execute through Pi;
- the provider-owned permission broker tool is never advertised back through MCP, preventing recursion.

Do not execute Pi tool implementations directly from provider internals; that would bypass Pi hooks, rendering, policy, and transcript handling.

## 10. State persistence

Only non-secret metadata is stored under Pi's agent directory:

```text
$PI_CODING_AGENT_DIR/antigravity-acp-provider/
  config.json            # permission, runtime-update and tool-activity modes
  native-sessions.json   # generation catalogue; 0600, atomic rename under a short lock
  native-history/        # one append-only receipt log per generation; 0700/0600
  history-events.jsonl   # metadata-only history operation log; 0600
```

Writer claims live in the provider's Antigravity data directory (`~/.gemini/pi-antigravity-acp/pi-branching-claims/`) so every provider process sharing that storage sees them. Google OAuth credentials stay in Antigravity's own store. API keys use Pi auth storage and are injected over ACP. Never persist prompt text, file content, permission diffs, stderr wholesale, or MCP bearer tokens. Logout writes an empty catalogue and leaves native conversations and receipts on disk.

## 11. Shutdown ownership

A top-level `Runtime.dispose(reason)` is idempotent:

1. reject new work;
2. cancel/deny permission and MCP requests;
3. send session cancel for active prompts;
4. close SDK transports/stdin;
5. kill remaining process groups with escalation;
6. close local MCP server;
7. clear timers/listeners/maps;
8. await all teardown promises with a bounded deadline.

Call it on Pi `session_shutdown`, extension unload/reload if exposed, process fatal conditions, and test teardown. Individual idle evictions use the same lower-level connection close path.

## 12. Architecture invariants to assert in tests

- A process generation cannot emit into a successor's stream.
- One ACP notification belongs to exactly one session/turn.
- One Pi session never shares history with another by cwd accident.
- One current user message produces at most one ACP prompt request.
- A permission result resolves only its original pending request.
- A completed Gemini tool is never executed again merely for display.
- Every open Pi block closes before switch/terminal.
- Every pending promise settles on abort/exit/dispose.
- Model id is set before prompt and never silently stale.
- Binding watermark advances only after a known terminal outcome.
