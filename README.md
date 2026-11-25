# pi-antigravity-acp-provider

A first-class [Pi](https://github.com/earendil-works/pi) provider for **Google Antigravity** through `agy acp`, the ACP mode of Google's official `agy` CLI.

> **Important:** this package no longer uses `@google/gemini-cli`. The Gemini CLI individual Code Assist login path was retired and is not a supported authentication route. Antigravity/`agy` is the target runtime.

## Features

- Registers `antigravity-acp/*` models backed by Google Antigravity.
- Uses ACP protocol v1 and the official TypeScript SDK.
- Collapses Antigravity's effort-qualified IDs into one entry per model; Pi's Shift+Tab reasoning control selects low/medium/high and, where advertised, xhigh dynamically.
- Estimates token costs from known model-family catalog rates; these are reference estimates, not Antigravity subscription charges.
- Supports Pi streaming, cancellation, usage/quota metadata and lifecycle cleanup. Pi forks, `/tree` navigation, compaction and reopened sessions continue from the history Pi selected, with the tool calls and results recorded as structured history. See [Session history and branching](#session-history-and-branching).
- Routes compatible Pi tools through an authenticated loopback MCP bridge; doctor/status names omitted tools and their reasons.
- Supports persisted `default`, `auto-edit`, and `yolo` Antigravity permission modes. The requested default is `yolo`; switching to a prompting mode retains the single-use, fail-closed Pi permission broker.
- Advertises no ACP filesystem or terminal client capabilities.
- Provides setup, auth-health, logout/account-switching, qualification, quota, and runtime-update commands.
- Installs its own copy of the `agy` release it was qualified against, checks the archive's SHA-512 and the binary's SHA-256, and rehashes the binary at every launch. Newer official releases stay pending until a provider update qualifies them.
- Reports a 492,000-token context window and makes Pi compact before Antigravity would replace a conversation's history with its own summary. See [Session history and branching](#session-history-and-branching).
- Offers Antigravity's Gemini 4 and Claude models, which draw on separate quota limits.

## New-user setup

Install from the official Pi package gallery/npm:

```bash
pi install npm:pi-antigravity-acp-provider
pi
```

To run from source instead:

```bash
git clone https://github.com/zacbemis/pi-antigravity-acp-provider.git
cd pi-antigravity-acp-provider
npm install
pi --no-extensions -e ./extensions/index.ts
```

In Pi:

1. Optionally run `/antigravity-acp setup` for a runtime/auth preflight.
2. Run `/login`.
3. Choose **Sign in with an account**.
4. Choose **Google Antigravity (ACP)**.
5. If needed, wait while the provider downloads and verifies Google's `agy` release. Pi shows progress. The extracted binary is about 266 MB.
6. Complete the Google login in the browser.
7. Run `/antigravity-acp setup` again to perform a network auth probe and model discovery.
8. Run `/model` and select one of the `antigravity-acp` models.
9. Press **Shift+Tab** to choose the reasoning effort. Only tiers advertised by Antigravity are exposed. A model with a single tier (for example Argon Medium during rollout) remains a reasoning model with that tier; the provider does not invent Low/High variants.
10. Send a prompt. The default permission mode is `yolo`, so Antigravity-native commands and edits can run without confirmation.

Pi launches `agy` from the provider's own verified copy in `~/.local/opt/pi-antigravity-acp/` and ignores any `agy` on your `PATH`. It starts that copy as `agy acp` with its own conversation store, `~/.gemini/pi-antigravity-acp/`, and with `agy`'s self-update turned off. It runs on Apple silicon macOS only, the one platform that the provider has qualified.

Pi manages MCP servers for this provider. Configure servers and sign in with Pi's `/mcp` command. The provider exposes their tools through its authenticated loopback bridge. Each `agy acp` process gets a temporary view of `~/.gemini` that links the rest of that directory, including your sign-in, but leaves out your `mcp_config.json`, `agy` hooks and custom agents. The provider writes its own `mcp_config.json` there, listing only the bridge, so Antigravity waits up to 60 minutes for a Pi tool call. Depending on `nativeTools` (see [Commands](#commands)), the provider also writes a hook that denies built-in tools and its own agent definition.

Loopback MCP traffic is exempted from proxies in the ACP child environment. Explicit `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (and lowercase variants) are preserved. On macOS, when none are explicitly set, the provider passes the system's enabled HTTP proxy settings to the child. Set `PI_ANTIGRAVITY_ACP_PROXY` to an absolute HTTP/HTTPS proxy URL to explicitly override child proxy settings; the provider does not log the override or change its parent environment. Existing `NO_PROXY` lists and TLS certificate overrides are retained.

Standalone Pi builds also need Node.js to run the ACP supervisor. The provider looks for `node` or `nodejs` on `PATH`; set `NODE` to the executable path if neither is available. An explicit `SSL_CERT_FILE` is preserved; otherwise the provider uses a readable system CA bundle when available.

### SSH and headless Google login

When Pi is running over SSH, or on Linux without `DISPLAY`/`WAYLAND_DISPLAY`, `/login` automatically uses a manual browser relay:

1. Pi prints the Google authorization URL instead of trying to launch a browser on the server.
2. Open that URL in a browser on your local machine and finish Google sign-in.
3. Google redirects to an Antigravity loopback URL. The page may show a connection error because `127.0.0.1` refers to your local machine; copy the **complete final URL** from the browser address bar.
4. Paste that URL into Pi. The provider validates its host, port, path, and OAuth state, then relays it to Antigravity's loopback listener on the server. An SSH port-forward is not required.

Set `PI_ANTIGRAVITY_ACP_OAUTH_MODE=manual` to force this flow, or `PI_ANTIGRAVITY_ACP_OAUTH_MODE=browser` to force normal browser launch. OAuth URLs and callback codes are kept in a private temporary directory only for the duration of login and are never logged or persisted by this package.

For API-key authentication, choose **Enter an API key** and then **Antigravity Gemini API key** in `/login`, or set `GEMINI_API_KEY` before starting Pi.

The provider uses the Google sign-in that `agy` saves, in `~/.gemini/antigravity-cli/` or the macOS login keychain, so `agy` and this provider share one Antigravity account. Pi stores only a non-secret configured marker.

### Model availability

The provider offers Antigravity's Gemini 4 and Claude models, each with its effort levels as Pi thinking levels. Gemini and Claude models draw on separate quota limits, so a session can switch to a Claude model when the Gemini limit runs out and keep its Antigravity conversation. The model catalog comes from the official ACP server. `agy acp` exposes model and thinking level as separate selectors; the provider combines them for discovery and confirms both when applying Pi's reasoning choice. If a model change only partially succeeds, the affected session is discarded before retrying, rather than reusing a stale model selection. The offline catalog keeps Gemini 3.8 Flash first; listing Argon does not establish account eligibility. The last successfully discovered catalog is saved in Pi's model store and restored at the next startup, before Pi resolves `enabledModels` and `--model` patterns, so newly advertised models stay selectable before the network refresh finishes. A successful model listing or selection is not an inference/access probe: newly listed models can still fail because of plan eligibility, staged rollout, or backend availability. As of October 13, 2026, Google's [Argon announcement](https://www.antigravity.google/blog/gemini-4-argon-in-google-antigravity) and [model availability table](https://www.antigravity.google/docs/models/) list Gemini 4 Argon for Google AI Ultra and eligible Enterprise subscriptions, not AI Pro. If it returns `Requested entity was not found`, check access in the official Antigravity app/CLI with the same account; do not guess alternate model IDs or assume the listing proves access. Use another advertised model while investigating.

Pi 1.6.0 can synthesize a model for a CLI ID missing from its startup catalog, copying the thinking map from another model of the same provider. Background discovery updates `get_available_models`, but does not replace that already-selected model in `get_state`; `set_model` does. Neon is in the offline catalog for cold startup. For other IDs, the provider corrects stale thinking maps from an exact catalog match before streaming, and never uses another family's thinking map for an unknown `gemini-4-*` model.

## Commands

```text
/antigravity-acp setup
/antigravity-acp doctor
/antigravity-acp doctor --verbose
/antigravity-acp status
/antigravity-acp quota
/antigravity-acp update
/antigravity-acp updates [automatic|notify|manual]
/antigravity-acp qualify
/antigravity-acp logout
/antigravity-acp account
/antigravity-acp permissions
/antigravity-acp permissions default
/antigravity-acp permissions auto-edit
/antigravity-acp permissions yolo
/antigravity-acp tool-activity [off|compact|full]
```

Type `/antigravity-acp ` to autocomplete subcommands and their options, including permission modes, tool-activity modes, update policies, and `doctor --verbose`. Completion stays under the existing command rather than adding top-level slash commands for each action.

Permission, runtime-update, and tool-activity modes are saved in `$PI_CODING_AGENT_DIR/antigravity-acp-provider/config.json` (where `PI_CODING_AGENT_DIR` defaults to `~/.pi/agent`). Update checks default to `automatic`, and `toolActivity` defaults to `compact` (one line per Antigravity `tool_call` start; `off` hides them, `full` includes all updates and details). Records of the Antigravity conversations each Pi session uses are saved beside the config in `native-sessions.json`, with receipts in `native-history/` and a log of history operations in `history-events.jsonl`.

`nativeTools` controls Antigravity's built-in tools, such as `run_command`, `read_file`, `edit_file`, `invoke_subagent` and `search_web`, and chooses which Antigravity agent runs:

| `nativeTools` | Agent | Built-in tools | Antigravity's system prompt |
|---|---|---|---|
| `"all"` (default) | Antigravity's standard agent | available | unchanged |
| `"blocked"` | Antigravity's standard agent | declared, but every call is denied | unchanged, plus a note that the built-in tools are disabled |
| `"none"` | the provider's own agent | not declared | replaced by a one-line agent prompt |

With `"blocked"` and `"none"`, a hook denies every tool whose name does not start with `mcp_`, so only Pi's tools run. The model sees the denial reason, which tells it to use the MCP tools. With `"blocked"`, Antigravity's system prompt still describes the built-in tools and cannot be removed, so the provider appends a short note saying they are disabled and the model should use the session's MCP tools. The note does not name Pi or include Pi's instructions. With `"none"`, the agent definition sets `excludeDefaultComponents`, which leaves out Antigravity's default prompt sections and built-in tools. The hook also denies `manage_task`, `list_resources` and `read_resource`, which Antigravity still declares for this agent. This cuts Antigravity's own share of each request from about 10,000 tokens to a few hundred.

`"none"` is the only setting that runs a custom agent. Antigravity has charged custom-agent sessions more quota than standard-agent sessions before: [agy 1.5.17 charged them four times the Gemini quota per token](https://github.com/google-antigravity/antigravity-cli/issues/1890) until Google reverted the change on November 30, 2026. If that happens again, switch to `"blocked"` to keep Pi's tools as the only tools that run on the standard agent. `/antigravity-acp doctor` shows the setting and which agent it runs. Any other value fails the request with an error that names `config.json`. The setting applies from the next prompt, which rebuilds the conversation under the new setting.

On first use of a custom profile without a config, existing permission/update settings are copied from the default agent directory (or the legacy Gemini-provider config). Existing custom configs are never overwritten, and saved sessions are not copied. **Custom Pi profiles do not isolate Antigravity accounts or managed runtimes:** Antigravity's OAuth credentials and runtime installation remain in their shared locations.

`logout`/`account` runs Antigravity's own logout and empties `native-sessions.json`. Because `agy` and this provider share one sign-in, sign in again afterwards with either one. Antigravity's own conversation files stay on disk. Run Pi's `/logout` afterward to remove the Pi credential marker, then `/login` for the new account. `update` checks Google's `agy` release manifest and installs the qualified release if it is missing. The provider only reports newer releases. See [Runtime updates](docs/RUNTIME-UPDATES.md).

`quota` shows each Antigravity quota group with the remaining percentage and UTC reset time of each limit, then this Pi process's token totals. The provider reads the quota with `agy usage --json`, which runs no model turn. It caches the result for 60 seconds. Other Pi extensions can request the same snapshot:

```ts
pi.events.emit("antigravity-acp:quota:request", { reply: (result) => { /* ... */ } });
```

`reply` is called exactly once per emitted request object, even when several provider instances share the event bus, with `{ ok: true, quota }` or `{ ok: false, error }`. `quota` is an `AntigravityQuotaSnapshot`, exported as a type by the package: `{ at: number; groups: { displayName: string; buckets: { window: string; remainingFraction: number; resetTime?: string }[] }[] }`. `at` is the read time in epoch milliseconds, `window` is `weekly`, `5h`, or the server's label for any other limit, `remainingFraction` has 1% precision, and `resetTime` is ISO 8601 at minute precision.

### Error diagnostics

A turn that fails with a provider error also carries one entry in the assistant message's `diagnostics`, so hosts and extensions can branch on fields instead of parsing `errorMessage`:

```ts
{ type: "antigravity-acp:error", timestamp, error: { name, message, code }, details? }
```

`error.code` is one of `auth`, `model`, `protocol`, `quota`, `spawn`, `timeout`, `process_exit`, `invalid_input`, `aborted`, `context_overflow`, `history_unsupported`, `history_unavailable`, `history_conflict` or `history_io`. Quota errors add `details`:

- Account quota exhausted: `{ reason: "account_exhausted", model, resetAt? }`, with `resetAt` as an ISO 8601 time.
- Persistent 429 `RESOURCE_EXHAUSTED`: `{ reason: "rate_limited", retries, nextRetryMs? }`.

## Session history and branching

Antigravity keeps each conversation in its own database under `~/.gemini/pi-antigravity-acp/conversations`. The provider records which of those conversations contains which part of a Pi session's history, so a new prompt continues exactly the history Pi selected:

- When the selected history is what an Antigravity conversation already holds, the provider resumes that conversation, including after a Pi restart.
- After `/fork`, `/tree` navigation, compaction, or an edit to earlier messages, the provider creates a new Antigravity conversation. It copies the longest part of an earlier conversation that still matches the selected history, then adds the rest of Pi's selected messages as structured history: user text and images, assistant text, tool calls and their results. Copying never changes the earlier conversation, so returning to another branch finds its own history. Antigravity's system prompt names the conversation, so the first prompt in a new conversation is not served from the model's prompt cache. Later prompts in it are.
- Historical tool calls are never run again. A call with no selected result is recorded as an error that says no result was present. A result whose call is outside the selected history, a permission decision, and another provider's thinking are kept as labeled text. Antigravity's content filter can block a Claude reply that draws on a message holding such labeled thinking.

When added messages include Antigravity replies, Pi shows a notice. Pi records the text, tool calls and results of those replies. Antigravity's thoughts and the steps of its own built-in tools exist only in Antigravity's conversation, so a rebuilt conversation lacks them. The notice lists how many messages kept their original records and how many were added from Pi. A session last used with an earlier version of this provider gets this notice the first time it continues, because that version kept no records that match its conversations to Pi's history. Sessions last used with the standalone Antigravity ACP server also import their history in full once, because `agy` keeps a separate conversation store.

Rebuilding history needs an Antigravity runtime whose storage format this provider has tested: currently the `agy` CLI 1.5.27 on Apple silicon macOS. On other runtimes, new sessions and prompts that continue unchanged history still work, but a prompt that needs rebuilt history fails with a `history_unsupported` error. `/antigravity-acp doctor` shows which case applies and the most recent history operation.

Each model reports a context window of 492,000 tokens, although the models accept about 1M. Antigravity records a 512,000-token limit for every Gemini model it offers, and it replaces a conversation's history with its own summary once a request would pass a point between 500,000 and 508,000 tokens. ACP has no setting that raises that limit. `AGY_CLI_AUTO_COMPACT_OVERRIDE` raises it only in the `agy` terminal app.

Pi decides whether to compact only before your next prompt and after the model finishes answering one, so a long series of tool calls could reach Antigravity's limit before Pi checks. The provider checks every prompt and every set of tool results before sending them. It adds an estimate of the new content to Antigravity's own token count for the history that the conversation already holds. When the total would pass 492,000 tokens, the request fails with a context-overflow error, and Pi compacts and retries. The conversation then continues from Pi's summary, or your compaction extension's, rather than Antigravity's. The estimate counts one token per three bytes of text, which overstates prose. Antigravity has no count yet for messages added to a rebuilt conversation, so the provider estimates those the same way. A rebuilt conversation can therefore compact somewhat sooner than one that Antigravity has already counted.

Antigravity keeps roughly the first 200,000 characters of a single message and drops the rest. Send longer material as several messages, or have the model read it from a file.

A parallel tool batch that has to be rebuilt lists its results in call order, and any message you sent while the tools ran comes after the results. Every message and result is kept.

## Development

```bash
npm run check
npm run test:real-acp  # initializes the installed agy acp
npm run test:live      # sends a real authenticated prompt
npm run test:qualify   # live ACP, session-branching, tool-policy and model-switch qualification
npm run test:packed
npm audit --audit-level=moderate
```

CI checks Node 22.19.0 and 24, including typechecking, unit tests, packed installation and the full dependency audit. Live authenticated tests are opt-in and are not part of PR CI. See [`docs/MAINTENANCE.md`](docs/MAINTENANCE.md) for update and release policy.

### Turn progress and recovery

Prompts are bounded by inactivity, not total turn duration: streaming progress resets a 10-minute idle window. An outstanding native tool, parked Pi tool, or permission request gets a **finite 60-minute no-progress window** instead, so long work completes without making stuck tools wait forever. Antigravity waits just as long for a Pi tool call, because the process lists the bridge in its private MCP configuration with that window as the call timeout. Cancellation still sends `session/cancel`, answers parked requests, and closes an unresponsive agent after its 1.5-second grace period. The interactive permission broker retains its two-minute response limit. Integrations can override `promptIdleTimeoutMs` and `promptWorkIdleTimeoutMs` in connection options with positive finite durations; initialize/auth/session-setup deadlines are unchanged.

If the ACP prompt ends while Pi is still executing a tool, the provider releases the abandoned ACP requests. A late Pi result then becomes part of the history rebuilt for a new prompt instead of leaving Pi waiting on an already-ended continuation. The tool does not run again, and cancellation remains available.

A message you send while a Pi tool runs reaches the model in the same Antigravity turn. Pi queues the message after the tool results. The provider appends it to the last of those results, marked as your message rather than tool output. The conversation continues without being rebuilt. When the only pending result is a permission decision, the provider has no tool result to attach the message to. It then ends the parked turn, so the next prompt rebuilds the history with your message in it.

Warm ACP bindings are bounded by a default capacity of four and a five-minute idle expiry. Active prompts and parked tool/permission requests are not evicted; saved session records remain available for later restoration.

System instructions travel separately from conversation history. Instructions larger than 256 KiB UTF-8 fail clearly rather than being silently shortened. ACP has no mid-prompt system-update RPC, so an instruction change received with tool or permission results finishes the existing prompt under its original instructions. The next prompt rebuilds the selected history and sends the new instructions with it.

When Antigravity reports that the account's quota is exhausted, the turn ends with `stopReason: "error"` and `Antigravity quota exceeded for <model>. Resets at <ISO 8601 time>.` (the reset part is omitted when Antigravity gives none). Pi does not retry quota errors automatically. The failed turn is not saved, and the ACP session stays warm for the next prompt.

A user message such as `/plan`, `/usage` or `/logout` reaches the model as text: the provider puts an invisible U+200B before those three commands (and before any slash that starts the message) so the Antigravity server does not run them. Other slashes, such as paths, are left untouched. The marker is removed before the model sees the text.
The model path can also refuse requests with HTTP 429 `RESOURCE_EXHAUSTED` (rate limit or entitlement) while plan usage looks healthy. Antigravity then retries with backoff indefinitely, logging only to stderr. The provider tolerates two such retries per inference and 15 seconds of announced retry delay in total. The third retry, announced delays beyond that budget, or silence lasting 30 seconds past a retry's announced delay without model progress fail the turn with a `quota` error that reports the retry count and next delay and suggests retrying later or switching provider. The message starts with `Antigravity quota exceeded`, so Pi does not retry it automatically. The agent process is then closed, as after an inactivity timeout, so the retry loop stops and the next prompt starts a fresh one.

## Security boundary

This launches a full coding agent with the user's OS privileges. **The default `yolo` mode permits Antigravity-native commands and edits without confirmation.** In `yolo` mode the provider starts `agy` with `--dangerously-skip-permissions`, which a running process cannot drop, so switching between `yolo` and a prompting mode restarts the affected Antigravity processes. Use `/antigravity-acp permissions default` for confirmation prompts, or set `"nativeTools"` to `"blocked"` or `"none"` to deny those tools. Disabling ACP filesystem/terminal **client callbacks is not a sandbox** for Antigravity-native tools. Pi hooks govern tools routed through the `pi_` MCP namespace; Antigravity-native tools remain governed by Antigravity policy and ACP permission requests. New/restored sessions must advertise and confirm the requested permission mode. Unsupported or failed mode changes close affected sessions; an executing turn is stopped before changing its policy. Unexpected mode-change notifications also invalidate the session. Doctor/status distinguishes requested policy from each live binding's confirmed mode. This protocol enforcement is not a sandbox.

## Compatibility

The current development tree is tested with Pi 1.5.2 and requires Node.js 22.19.0 or newer; development is pinned to Pi 1.5.2, ACP SDK 2.6.0, and ACP protocol 1. The provider uses the SDK's `client()` app API and explicitly selects its full-v1 `/unstable` entrypoint for draft prompt usage and session lifecycle features. It supports stable session configuration options and retains compatibility with older Antigravity model-selection metadata; it does not enable experimental ACP v2. See [the SDK migration notes](docs/ACP-SDK-MIGRATION.md). Upgrade Pi before upgrading from provider 0.1.12. Pi supplies the host packages at runtime, so their peer ranges remain `*` as required by Pi's package contract; this is not a promise of compatibility with every Pi version. Transcript system instructions and tool additions/removals are replayed into ACP checkpoints, replacing stale warm sessions when that state changes. The provider runs `agy` 1.5.27 on Apple silicon macOS and supports no other platform. ACP session setup allows up to two minutes for slow first-run initialization, while transport shutdown rejects pending requests immediately.

During browser authentication, Chromium may write `Opening in existing browser session.` to the ACP process's inherited stdout. The transport ignores only that exact known compatibility line and reports its count in `doctor`; all other non-JSON stdout remains a fatal protocol error.

Earlier repository documents analyzing `@google/gemini-cli@0.58.0` describe the superseded implementation and are retained only as historical research. See [`docs/ANTIGRAVITY-MIGRATION.md`](docs/ANTIGRAVITY-MIGRATION.md).

## License

MIT
