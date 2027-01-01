# pi-antigravity-acp-provider

pi-antigravity-acp-provider is a [Pi](https://github.com/earendil-works/pi) model provider for Google Antigravity through `agy acp`, the ACP mode of Google's `agy` CLI. Pi manages the terminal interface, tools, and session tree while Antigravity's Gemini and Claude models handle model requests.

Tested with Pi 1.11.0 on Apple silicon Macs. Requires Node.js 22.19.0 or later. On Node.js 26, install 26.15.1 or later.

This is a fork of [Zac Bemis's `pi-antigravity-acp-provider`](https://github.com/zacbemis/pi-antigravity-acp-provider). It runs only Google's `agy` CLI, continues Pi forks and `/tree` branches from Antigravity's own conversation records, and keeps Pi in charge of compaction. Selected upstream fixes are cherry-picked with their authors. See [Differences from upstream](#differences-from-upstream) for the comparison, [CHANGELOG.md](CHANGELOG.md) for the fork's changes, and [DEVELOPMENT.md](DEVELOPMENT.md) for contributor notes and how upstream changes are taken in.

## How it works

The provider translates each Pi model request into a prompt in an Antigravity conversation over ACP and converts Antigravity's streamed text, thinking, and tool calls back into Pi events.

### Architecture

```
┌─ Pi ──────────────────────────────────────────────────────────────────┐
│                                                                       │
│   Pi's agent loop                  ┌────────────────────────────────┐ │
│   (TUI, tools, history)            │ pi-antigravity-acp-provider    │ │
│                                    │ a Pi model provider            │ │
│        model request ─────────────►│                                │ │
│                                    │ · pairs each Pi session with   │ │
│        text, tool calls ◄──────────│   an Antigravity conversation  │ │
│                                    │ · serves Pi's tools over MCP   │ │
│                                    │ · keeps the context in bounds  │ │
│                                    └───────────────┬────────────────┘ │
└────────────────────────────────────────────────────┼──────────────────┘
                                                     │ ACP over stdio
┌─ agy acp  (child process, verified agy 1.6.4) ─────▼──────────────────┐
│  signed in with your Google account, shared with the agy CLI          │
│  sees Pi's tools as mcp_pi-bridge_pi_read, mcp_pi-bridge_pi_bash, …   │
│  keeps conversations under ~/.gemini/pi-antigravity-acp/              │
└────────────────────────────────────────────────────┬──────────────────┘
                                                     ▼
                                          Gemini and Claude models
```

Each `agy acp` process gets a temporary view of `~/.gemini`. It uses your sign-in but has its own MCP configuration, hooks, and custom agents. Pi supplies the global instructions and skill list. Global rules and skills in `~/.gemini/config` are omitted from this view, along with workspace skills under `.agents/skills/` that Pi already lists. Standalone `agy` still reads your configuration directly.

Antigravity reads the real project directory during chats, so it can also load a project's `AGENTS.md` as a workspace rule. Model discovery and sign-in use a separate directory and the standard agent.

### Turn lifecycle

```
                  Pi                      provider                agy acp
                  │                         │                         │
 your prompt      ├── prompt ──────────────►│                         │
                  │                         ├── session/prompt ──────►│
                  │◄── text, thinking ──────┤◄── streamed reply ──────┤
                  │◄── tool call: bash ─────┤◄── MCP call: bash ──────┤ waits
 Pi runs bash     │                         │                         │   ⋮
 (you may steer)  │                         │                         │   ⋮
                  ├── result (+ steer) ────►├── prompt if steering ──►│
                  │                         ├── MCP result ──────────►│ goes on
                  │◄── final text ──────────┤◄── rest of the reply ───┤
 reply done       │                         │                         │
```

While Pi runs a tool, Antigravity waits on that MCP call for up to 60 minutes. If you send a message while the tool runs, the provider sends it as a user message on the same turn before returning the tool result, so the model receives your instructions separately from the tool output.

### Tool forwarding

Pi's active tools are exposed through an authenticated MCP server inside the Pi process. Because Pi executes the calls, Pi's hooks and permission extensions apply to them. Each Antigravity process lists that server in its private `mcp_config.json`, and every tool is declared to the model with its own schema. `/antigravity-acp doctor` lists any Pi tool that the bridge cannot expose and explains why.

Antigravity's built-in tools, such as `run_command`, `read_file`, and `invoke_subagent`, remain available by default while a note in Antigravity's system prompt asks the model to prefer Pi's tools. The `nativeTools` setting can drop the note, deny the built-in tools, or remove them (see [Settings](#settings)).

### Session reuse and rebuilds

Antigravity stores each conversation in its own database under `~/.gemini/pi-antigravity-acp/conversations`. Mapping records track which Antigravity conversation holds each part of a Pi session's history so a new prompt continues the exact history Pi selected:

- A running conversation is reused when its history matches, or resumed after a restart. Each conversation gets the same private directory path on restart so Antigravity can find uploaded files and reuse its cached prompt, while each launch creates that directory from scratch with fresh MCP credentials.
- After `/fork`, `/tree` navigation, compaction, or an edit, the provider copies the longest matching part of the selected history into a new conversation and imports the rest from Pi. The copy gets its own files for uploaded media and large tool results. The original conversation stays intact.
- When importing a tool result that exceeds Antigravity's 48 KiB inline limit, the provider attaches the full output as plain text to the original tool result. That attachment counts toward the conversation's context window without taking space in your next message.
- Historical tool calls never run again. A call with no selected result is recorded as an error stating that no result was present. A result whose call is outside the selected history, a permission decision, and another provider's thinking are stored as labeled text. Antigravity's content filter can block a Claude reply that draws on a message holding such labeled thinking.

Pi records the text, tool calls, and results of Antigravity's replies. A native copy also preserves Antigravity's thoughts and built-in tool steps. If a matching conversation cannot be copied, Pi shows a notice and the provider imports the affected messages from Pi's history. A parallel tool batch imported this way lists its results in call order, followed by any messages you sent while the tools ran.

On Apple silicon macOS, this fork uses `agy` 1.6.4. After updating the provider, run `/reload` in each open Pi session. If an upgrade changes the runtime, the first prompt rebuilds the selected history from Pi because native records are copied only within the same storage version. `/antigravity-acp doctor` shows the runtime and the most recent history operation.

### Context window and compaction

Each `agy acp` process runs with `AGY_CLI_AUTO_COMPACT_OVERRIDE=786432`, while Pi gets a 766,000-token context window. That 20,432-token margin lets Pi account for estimation differences and compact first. This override applies regardless of your shell settings, leaving standalone `agy` configurable separately.

Pi can compact between a tool call and the model's next reply. When that happens, the provider cancels the waiting Antigravity prompt and continues from Pi's summary and the messages Pi kept, including any completed tool results.

Before sending a prompt or tool-result batch, the provider checks estimated token usage against the window. It starts with Antigravity's last measured token count, then estimates new text, media, and message and tool-call formatting. Until the first measurement, it also budgets for the agent prompt and Pi's tool declarations, so an imported conversation can reach the limit sooner than one Antigravity has already measured.

If the estimate exceeds the window, the provider reports a context overflow to Pi. It also checks for truncation and native summaries before passing a tool call to Pi or accepting a reply. If Antigravity has shortened the history, the provider rejects the affected call or reply and reports the overflow so Pi can compact and retry from its own history. When automatic compaction is off, run `/compact`.

Antigravity limits a single user message to 191,985 bytes of text, including any Pi instructions sent with it. When the combined text exceeds that limit, the provider adds the user messages to the conversation first and sends a short continuation. Any individual message over the limit is attached as plain text. Its full text still counts toward the context window.

## Install

This fork is not published to npm. The `pi-antigravity-acp-provider` package on npm belongs to upstream and lacks these changes. Clone the fork into Pi's extension directory so Pi discovers it:

```bash
git clone https://github.com/w-winter/pi-antigravity-acp-provider.git ~/.pi/agent/extensions/pi-antigravity-acp-provider
cd ~/.pi/agent/extensions/pi-antigravity-acp-provider
npm install
```

Start Pi, or run `/reload` in an existing session. To load the extension for one run instead, start Pi from the checkout with `pi -e ./extensions/index.ts`.

In Pi:

1. Optionally run `/antigravity-acp setup` to check the runtime and sign-in state.
2. Run `/login`, choose **Sign in with an account**, then **Google Antigravity (ACP)**.
3. If needed, wait while the provider downloads and verifies Google's `agy` release. Pi shows progress. The extracted binary is about 313 MB.
4. Complete the Google sign-in in your browser.
5. Run `/antigravity-acp setup` again to verify sign-in over the network and discover models.
6. Run `/model` and select one of the `antigravity-acp` models.
7. Press **Shift+Tab** to choose the reasoning effort. Only the levels that Antigravity advertises for that model are offered.
8. Send a prompt. The default permission mode is `yolo`, so Antigravity's built-in commands and edits run without confirmation.

Authentication reuses the Google sign-in that `agy` saves in `~/.gemini/antigravity-cli/` or the macOS login keychain, so `agy` and this provider share one Antigravity account. Pi stores only a non-secret configured marker. To use an API key instead, choose **Enter an API key** and then **Antigravity Gemini API key** in `/login`, or set `GEMINI_API_KEY` before starting Pi.

Pi launches `agy` from the provider's verified copy in `~/.local/opt/pi-antigravity-acp/` and ignores any `agy` on `PATH`. The provider checks the downloaded archive's SHA-512 and the binary's SHA-256, starts the binary as `agy acp` with its own conversation store and `agy` self-update disabled, and re-verifies the binary whenever the file changes. Newer official releases stay pending until a provider update qualifies them (see [Runtime updates](docs/RUNTIME-UPDATES.md)).

Standalone Pi builds also need Node.js to run the ACP supervisor. The provider looks for `node` or `nodejs` on `PATH`, or uses the executable named in `NODE`. It uses the CA bundle named in `SSL_CERT_FILE`, or a readable system CA bundle when that variable is unset.

Loopback MCP traffic is exempted from proxies in the ACP child environment. Explicit `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and their lowercase variants are preserved. On macOS, when none are set, the provider passes the system's enabled HTTP proxy settings to the child. Set `PI_ANTIGRAVITY_ACP_PROXY` to an absolute HTTP or HTTPS proxy URL to override proxy settings for the child process. The provider omits this value from all logs. Existing `NO_PROXY` lists and TLS certificate overrides are kept.

### SSH and headless Google login

When Pi runs over SSH, or on Linux without `DISPLAY` or `WAYLAND_DISPLAY`, `/login` automatically uses a manual browser relay:

1. Pi prints the Google authorization URL instead of trying to launch a browser on the server.
2. Open that URL in a browser on your local machine and finish Google sign-in.
3. Google redirects to an Antigravity loopback URL. The page may show a connection error because `127.0.0.1` refers to your local machine. Copy the complete final URL from the browser address bar.
4. Paste that URL into Pi. The provider validates its host, port, path, and OAuth state, then relays it to Antigravity's loopback listener on the server. An SSH port-forward is not required.

Set `PI_ANTIGRAVITY_ACP_OAUTH_MODE=manual` to force this flow, or `PI_ANTIGRAVITY_ACP_OAUTH_MODE=browser` to force a normal browser launch. OAuth URLs and callback codes stay in a private temporary directory only for the duration of login and are never logged or persisted by this package.

## Features

- Select Antigravity's Gemini and Claude models from Pi's model menu, with each model's advertised effort levels on Shift+Tab. Gemini and Claude models draw on separate quota limits, so a session can switch to Claude when the Gemini limit runs out while keeping its Antigravity conversation.
- Run Pi's tools during Antigravity conversations, for up to 60 minutes per call.
- Steer the model while a Pi tool runs, within the same turn.
- Continue Pi forks, `/tree` branches, compacted sessions, and reopened sessions from the history Pi selected.
- Let Pi compact before Antigravity replaces a conversation's history with its own summary.
- Keep, discourage, deny, or remove Antigravity's built-in tools, and choose whether a custom agent runs.
- Read Antigravity quota without a model turn, from a command or from other extensions.

### Attach PDFs, audio, or video

Select an Antigravity model and run `/antigravity-acp attach` once per file, then send your question as a normal message. The entire argument is treated as the path, including spaces:

```text
/antigravity-acp attach ~/Downloads/screen recording.mp4
/antigravity-acp attach ~/Downloads/narration.wav
Which screen changes happen before the narrator mentions the settings menu?
```

PDFs require `qpdf` on `PATH` and must open without a password (for example, `/antigravity-acp attach ~/Downloads/brief.pdf`). Audio and video require `ffprobe` from FFmpeg. Supported formats are PDF, WAV, MP3, M4A, AAC, FLAC, OGG, MP4, MOV, and WebM.

Before uploading the original bytes, the provider checks the page count or duration locally. Each file can be up to 20 MiB, and the complete ACP request, including base64 data, must fit in 32 MiB. The selected model determines which formats it can interpret.

The model can also request a file with `attach_media`. Pi asks you to confirm the path before upload, even in `yolo` mode. Antigravity's built-in tools follow the separate [native tool policy](#antigravitys-built-in-tools).

Pi saves each attachment in the session so it can replay the original bytes even if you edit or move the file. Other providers receive the attachment label. Treat the session file and its forks as copies of the media when sharing them.

## Settings

Settings are stored in `$PI_CODING_AGENT_DIR/antigravity-acp-provider/config.json`, where `PI_CODING_AGENT_DIR` defaults to `~/.pi/agent`:

| Key | Values | Default |
|---|---|---|
| `permissions` | `default`, `auto_edit`, `yolo` | `yolo` |
| `runtimeUpdates` | `automatic`, `notify`, `manual`; see [Runtime updates](docs/RUNTIME-UPDATES.md) | `automatic` |
| `toolActivity` | `off`, `compact` (one line when an Antigravity built-in tool starts, or when Antigravity rejects a Pi tool call), `full` (every update and its details) | `compact` |
| `nativeTools` | `preferMcp`, `all`; experimental: `blocked`, `none` | `preferMcp` |

Records of the Antigravity conversations used by each Pi session are saved beside the config in `native-sessions.json`, with receipts in `native-history/` and a log of history operations in `history-events.jsonl`.

### Antigravity's built-in tools

Antigravity can omit Pi tools when their schemas and other customizations exceed its 20,000-token budget. After a completed turn, the provider checks the tools in the last model request and warns you about newly missing tools. Run `/antigravity-acp doctor` to see which tools are missing, then inspect their schemas or disable tools you do not need.

`nativeTools` controls Antigravity's built-in tools, such as `run_command`, `read_file`, `edit_file`, `invoke_subagent`, and `search_web`, and chooses which Antigravity agent runs:

| `nativeTools` | Agent | Built-in tools | Antigravity's system prompt |
|---|---|---|---|
| `"all"` | Antigravity's standard agent | available | unchanged |
| `"preferMcp"` (default) | Antigravity's standard agent | available | unchanged, plus a note asking the model to prefer the MCP tools |
| `"blocked"` (experimental) | Antigravity's standard agent | declared, with a hook to deny calls | unchanged, plus a note that the built-in tools are disabled |
| `"none"` (experimental) | the provider's own agent | default tools omitted | replaced by a one-line agent prompt |

> [!WARNING]
> Use `"preferMcp"` (recommended) or `"all"`. These are the two supported modes, and both are tested with a signed-in Antigravity account for each runtime release.
>
> `"blocked"` and `"none"` are experimental and tested offline only. Their behavior on `agy` 1.6.4 is unverified, so we recommend against using either mode.
>
> Both experimental modes use a hook to deny every built-in tool. `"none"` also selects a custom agent with `agy acp --agent`. The [Antigravity terms](https://antigravity.google/terms/) permit supported hooks and custom agents, while [Google forum support left the case of denying every built-in tool unresolved](https://discuss.ai.google.dev/t/section-6-b-custom-agent-or-hook-that-denies-agys-built-in-tools-permitted-customization-or-the-stripped-runtime-case/212704/3). Two users reported suspensions while using custom agents over ACP: [one with OpenCode](https://discuss.ai.google.dev/t/antigravity-access-suspended-while-using-agy-acp-with-a-custom-agent-and-systemprompt-append-from-opencode-which-part-is-not-allowed/210892) and [one with default components disabled](https://discuss.ai.google.dev/t/antigravity-cli-disabled-for-tos-violation-while-run-through-acp-google-ai-ultra/211712). The cause of each suspension is unknown. A [forum moderator described a one-appeal limit](https://discuss.ai.google.dev/t/antigravity-access-restricted-before-the-nov-30-terms-update-appeal-already-filed/208552) and permanent suspension for a repeat violation.

`"preferMcp"` runs no hook and keeps the built-in tools available. The provider appends a note to Antigravity's system prompt asking the model to use the MCP tools instead of built-in tools that perform the same job. That note is generated from the tools declared in the session: it maps whichever of Pi's `read`, `edit`, `write`, `bash`, and `powershell` tools are declared to the built-in tools they replace, recommends Pi's `codemode` tool for batching tool calls when declared, and tells the model to keep following Antigravity's reading and searching guidance using the MCP tools' own parameters. Any built-in tool that the model still invokes runs normally. Because its steps exist only in Antigravity's conversation, they bypass Pi's hooks, are absent from Pi's history, and do not carry over into a rebuilt conversation.

In `"blocked"` mode, the model still sees the built-in tools, and the provider appends a note asking it to use MCP tools instead. In `"none"` mode, the custom agent sets `excludeDefaultComponents` to omit the default prompt sections and built-in tools. Both modes use a `PreToolUse` hook to reject calls whose names do not start with `mcp_`, including the task and resource helpers that Antigravity adds for custom agents.

Custom agents have also cost more quota: [agy 1.5.17 charged custom-agent sessions four times the Gemini quota per token](https://github.com/google-antigravity/antigravity-cli/issues/1890) until Google reverted the change on November 30, 2026. `/antigravity-acp doctor` shows the active `nativeTools` setting and agent. Any unrecognized value fails the request with an error naming `config.json`. Changing the setting takes effect on the next prompt and rebuilds the conversation under the new mode.

### Commands

```text
/antigravity-acp setup
/antigravity-acp doctor [--verbose]
/antigravity-acp status
/antigravity-acp attach <path>
/antigravity-acp quota
/antigravity-acp update
/antigravity-acp updates [automatic|notify|manual]
/antigravity-acp qualify
/antigravity-acp logout
/antigravity-acp account
/antigravity-acp permissions [default|auto-edit|yolo]
/antigravity-acp tool-activity [off|compact|full]
```

Type `/antigravity-acp ` to autocomplete subcommands and their options.

`/antigravity-acp logout` and `/antigravity-acp account` run Antigravity's logout and clear `native-sessions.json`. Because `agy` and this provider share one sign-in, sign in again afterward with either one. Antigravity's own conversation files stay on disk. Run Pi's `/logout` afterward to remove the Pi credential marker, then `/login` for the new account. `/antigravity-acp update` checks Google's `agy` release manifest and installs the qualified release if it is missing.

On first use of a custom Pi profile without a config, existing permission and update settings are copied from the default agent directory. Existing custom configs are never overwritten, and saved sessions are not copied. Custom Pi profiles share Antigravity's credentials and managed runtime installation in their standard locations.

### Prompt cache

Run `/antigravity-acp status` or `/antigravity-acp doctor` to compare cache reads on the first model request with totals for the whole turn. A turn can start with a cache miss and still show a high overall hit rate if later requests reuse the prompt after tool calls.

For a per-turn record, filter `history-events.jsonl` for `stage: "prompt"`:

```bash
jq 'select(.stage == "prompt") | {at, cliVersion, model, history, reason, warmMiss, idleSeconds, firstInput, firstCacheRead, input, cacheRead}' \
  "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/antigravity-acp-provider/history-events.jsonl"
```

`history` is `new` for an empty conversation, `warm` for a running one, `resume` for a reopened one, or `materialize` for a copy or import. `warmMiss` explains why a running conversation could not continue, while `reason` explains a rebuild. Neither field describes the model's cache decision.

`firstInput` and `firstCacheRead` count fresh and cached input on the first model request. `input`, `cacheRead`, and `cacheWrite` count fresh input, cache reads, and cache writes across the turn. A missing counter is `null`, whereas `cacheRead: 0` means Antigravity reported no cached tokens. The percentage is the share of input tokens read from cache.

For `warm` and `resume`, `idleSeconds` measures the time since the previous turn finished. To see why the provider closed an idle process, look for an `eviction` event with the same `nativeSessionId`. Its reason is `idle` for a timeout or `capacity` when another session needed the slot. A `native-context-loss` event records whether Antigravity truncated the input or replaced history with a summary.

### Quota

Pi estimates token costs at API rates. For [Gemini Carbon](https://aistudio.google.com/docs/pricing#gemini-4-carbon) and [Gemini Neon](https://aistudio.google.com/docs/pricing#gemini-4-neon), Pi uses Google's standard rates for input, output (including thinking), and cached input. These estimates are separate from your Antigravity subscription charges and quota.

`/antigravity-acp quota` shows each Antigravity quota group with the remaining percentage and UTC reset time of each limit, followed by this Pi process's token totals. Quota is read with `agy usage --json`, which runs no model turn, and cached for 60 seconds. Other Pi extensions can request the same snapshot:

```ts
pi.events.emit("antigravity-acp:quota:request", { reply: (result) => { /* ... */ } });
```

The provider invokes `reply` once per emitted request object, even when multiple provider instances share the event bus, passing `{ ok: true, quota }` or `{ ok: false, error }`. The `quota` value has the exported type `AntigravityQuotaSnapshot`: `{ at: number; groups: { displayName: string; buckets: { window: string; remainingFraction: number; resetTime?: string }[] }[] }`. In that snapshot:

- `at` is the read time in epoch milliseconds.
- `window` is `weekly`, `5h`, or the server's label for another limit.
- `remainingFraction` has 1% precision.
- `resetTime` is an ISO 8601 timestamp at minute precision.

### Error diagnostics

A turn that fails with a provider error also carries one entry in the assistant message's `diagnostics` so hosts and extensions can branch on structured fields instead of parsing `errorMessage`:

```ts
{ type: "antigravity-acp:error", timestamp, error: { name, message, code }, details? }
```

`error.code` is one of `auth`, `model`, `protocol`, `quota`, `spawn`, `timeout`, `process_exit`, `invalid_input`, `aborted`, `context_overflow`, `history_unsupported`, `history_unavailable`, `history_conflict`, or `history_io`. Quota errors add `details`:

- Account quota exhausted: `{ reason: "account_exhausted", model, resetAt? }`, with `resetAt` as an ISO 8601 timestamp.
- Persistent 429 `RESOURCE_EXHAUSTED`: `{ reason: "rate_limited", retries, nextRetryMs? }`.

### Models

The model catalog comes from `agy acp`. Each model's effort-qualified IDs become one Pi model whose thinking levels match the levels Antigravity lists for it. Antigravity's plan-and-execute orchestrator models are excluded because the provider's history and context checks assume one model per turn. Pi subagents can pair planner and executor models instead. The last discovered catalog is saved in Pi's model store and restored at the next startup so newly advertised models stay selectable before the network refresh finishes. Gemini Helium and Gemini 4 Neon are also in the offline catalog for cold startup. A listed model can still fail because of plan eligibility, staged rollout, or backend availability. If one returns `Requested entity was not found`, check access in the official Antigravity app or CLI with the same account and use another advertised model meanwhile.

Pi warns you the first time in a turn that Antigravity reports a different model or reasoning level than requested. The turn continues. Before passing a tool call or permission request to Pi and at the end of the turn, the provider checks any new model responses. It logs each mismatch as a `model-mismatch` event in [`history-events.jsonl`](#prompt-cache).

Run `/antigravity-acp doctor` or `/antigravity-acp status` to compare the requested model with the final response model and recorded reasoning level. Both commands show how many responses in the last turn differed from the request and how many lacked enough information to check. The recorded level tells you which setting Antigravity used. Google's actual reasoning budget remains unknown.

## Reliability

A prompt has no limit on its total duration. Streaming progress resets a 10-minute idle window. While an Antigravity tool runs, Antigravity waits on a Pi tool, or a permission request is open, the idle window extends to 60 minutes. Antigravity waits just as long for a Pi tool call. Cancellation sends `session/cancel`, answers the tool and permission requests that Antigravity is waiting on, and closes an unresponsive agent after a 1.5-second grace period. The interactive permission broker has a two-minute response limit. Integrations can override `promptIdleTimeoutMs` and `promptWorkIdleTimeoutMs` in connection options with positive finite durations.

If the ACP prompt ends while Pi is still executing a tool, the provider releases the abandoned ACP requests. A late Pi result then becomes part of the history rebuilt for a new prompt, so the tool never runs again and cancellation remains available. When a message arrives with only a permission decision pending, the provider has no tool result to attach it to, so it ends the waiting turn and the next prompt rebuilds the history with your message in it.

Up to four idle Antigravity processes stay open for reuse, each for five minutes. Set `PI_ANTIGRAVITY_BINDING_IDLE_MS` before starting Pi to change the idle timeout in milliseconds. Keeping a process open does not extend Google's cache lifetime. A process with a running prompt or an open tool or permission request stays open until that work ends, and a closed process's conversation can be restored later.

System instructions travel separately from conversation history. If the instructions alone cannot fit alongside the short continuation, Pi reports an error and asks you to shorten them. Because ACP has no mid-prompt system-update request, an instruction change received with tool or permission results lets the existing prompt finish under its original instructions. The next prompt rebuilds the selected history with the new instructions.

If Antigravity requests account verification, Pi reports an authentication error. Open `agy`, complete verification, and retry the request in Pi.

When Antigravity reports that the account's quota is exhausted, the turn ends with `stopReason: "error"` and `Antigravity quota exceeded for <model>. Resets at <ISO 8601 time>.` (the reset sentence is omitted when Antigravity gives none). Pi does not retry quota errors automatically. The model path can also refuse requests with HTTP 429 `RESOURCE_EXHAUSTED` while plan usage looks healthy, in which case Antigravity retries indefinitely. The provider tolerates two such retries per inference and 15 seconds of announced retry delay in total, then fails the turn with a `quota` error reporting the retry count and next delay and closes the agent process to stop the retry loop.

User messages such as `/plan`, `/usage`, or `/logout` reach the model as text: the provider puts an invisible U+200B before those three commands, and before any slash that starts a message, so the Antigravity server does not execute them. Antigravity strips that marker before the model sees the text.

During browser authentication, Chromium may write `Opening in existing browser session.` to the ACP process's inherited stdout. The transport ignores only that exact line and reports its count in `/antigravity-acp doctor`. Any other non-JSON output is a protocol error.

## Security boundary

Starting an Antigravity session launches a full coding agent with your OS privileges. The default `yolo` mode permits Antigravity's built-in commands and edits without confirmation. In `yolo` mode, the provider starts `agy` with `--dangerously-skip-permissions`, which a running process cannot drop, so switching between `yolo` and a prompting mode restarts the affected Antigravity processes. Use `/antigravity-acp permissions default` for confirmation prompts. Do not rely on the experimental modes as a sandbox: if the denial hook fails to run, Antigravity can allow the call.

Although the provider advertises no ACP filesystem or terminal client capabilities, Antigravity's built-in tools still read, write, and run commands with your privileges. Pi's hooks govern Pi's tools over the MCP bridge, while Antigravity's built-in tools remain governed by Antigravity's policy and ACP permission requests. New and restored sessions must advertise and confirm the requested permission mode. Unsupported or failed mode changes and unexpected mode-change notifications close the affected session. `/antigravity-acp doctor` distinguishes the requested mode from each live connection's confirmed mode.

## Differences from upstream

This comparison uses [upstream `pi-antigravity-acp-provider` at `91ec299`](https://github.com/zacbemis/pi-antigravity-acp-provider/tree/91ec2994cbf7de6d0140ce8f5f1f0604a0b98adf) as its reference. The authenticated MCP bridge for Pi's tools, the permission broker and its scoping to Antigravity turns, the quota event API, error diagnostics, per-model thinking levels, subcommand autocomplete, and the SSH login relay are present in both, with several taken from upstream.

### Runtime and sign-in

- Runs `agy acp` from a provider-managed copy of `agy` 1.6.4 on Apple silicon macOS. Upstream runs Google's standalone ACP server by default, from an Ed25519-signed runtime catalog covering Linux, macOS, and Windows, and offers the installed `agy` CLI as an experimental second provider without managed updates, quota, account changes, or restoring sessions across restarts.
- Shares the `agy` CLI's Google sign-in. Upstream keeps a separate Google login for each Pi profile.
- Reads quota with `agy usage --json`. Upstream sends Antigravity's `/usage` command to a short-lived ACP session.

### History and branching

- Continues Pi forks, `/tree` branches, compaction, and reopened sessions from Antigravity's own conversation records: it resumes a conversation whose records match the selected history exactly, or copies the longest matching part and imports the rest as structured messages, tool calls, and results. When the selected history no longer matches its saved session, upstream starts a new session and replays Pi's history as text within a 180,000-byte prompt budget, trimming history that does not fit.
- Never runs historical tool calls again, and keeps each branch's conversation unchanged when another branch is rebuilt.
- Rebuilds the conversation before the next reply if Pi compacts while Antigravity waits for a tool result. [Upstream](https://github.com/zacbemis/pi-antigravity-acp-provider/pull/177) lets the waiting prompt finish, omits its outdated token count, and rebuilds on the following request.

### Context window

- Checks every prompt and set of tool results against a 766,000-token window so Pi can compact before Antigravity does. Upstream defaults to 450,000 tokens, accepts any configured value up to 1,000,000, and has no check between Pi's compaction points.

### Pi's tools and Antigravity's built-in tools

- Lists the Pi tool server in each process's private `mcp_config.json` with a 60-minute call timeout and declares every Pi tool with its schema. Upstream sends the server with the session, where calls time out after 180 seconds, adds a parameter guide for tools that load on demand, and caps Pi's built-in `bash` at 150 seconds even when the model omits the timeout.
- Offers `nativeTools`: `all`, `preferMcp` (a system-prompt note asks the model to prefer Pi's tools), `blocked` (a hook denies every built-in call on the standard agent), and `none` (a custom agent without Antigravity's default prompt or built-in tools). Upstream configures tool filters on the standalone server through `enabledTools` and `disabledTools`.

### Steering

- Uses ACP steering to send your message on the running turn before returning the Pi tool result. Upstream cancels the running prompt and sends the message as a new request with the tool result included as text.

### Models

- Offers Antigravity's Claude models with their effort levels as Pi thinking levels. Upstream groups effort levels only for Gemini models.
- Hides Antigravity's plan-and-execute orchestrator models.

### Diagnostics and distribution

- Installs from a clone of the fork. Upstream publishes to npm.
- Removes the standalone server's signed catalog, its publishing workflow, its native-history harness, and the planning documents that described the earlier Gemini CLI design.

### Changes developed separately upstream

Upstream also has capabilities that this fork has not incorporated:

- The standalone ACP server backend and its signed runtime catalog, including Linux, Intel macOS, and Windows support.
- A separate Google login for each Pi profile.
- Answering Antigravity's own question prompts through Pi's selectors and text inputs.
- An early Pi `start` event before runtime setup, and private debug logs of phase timings under `PI_ANTIGRAVITY_ACP_DEBUG=1`.
- A configurable `contextWindow`.

## License

MIT
