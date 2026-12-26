# pi-antigravity-acp-provider

A [Pi](https://github.com/earendil-works/pi) provider for **Google Antigravity** through `agy acp`, the ACP mode of Google's official `agy` CLI. You keep Pi's terminal, tools and session tree while Antigravity's Gemini and Claude models answer.

Tested with Pi 1.11.0 on Apple silicon Macs. The provider requires Node.js 22.19.0 or later. If you use Node.js 26, install 26.15.1 or later.

This is a fork of [Zac Bemis's `pi-antigravity-acp-provider`](https://github.com/zacbemis/pi-antigravity-acp-provider). It runs only Google's `agy` CLI, continues Pi forks and `/tree` branches from Antigravity's own conversation records, and keeps Pi in charge of compaction. Selected upstream fixes are cherry-picked with their authors. See [Differences from upstream](#differences-from-upstream) for the comparison, [CHANGELOG.md](CHANGELOG.md) for the fork's changes, and [DEVELOPMENT.md](DEVELOPMENT.md) for contributor notes and how upstream changes are taken in.

## How it works

Pi keeps the terminal, the tools and the session history. Antigravity runs the model. The provider sits between them as a Pi model provider: it turns each Pi model request into a prompt in an Antigravity conversation, and turns Antigravity's reply back into Pi's text, thinking and tool calls.

### The pieces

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

Each `agy acp` process gets a temporary view of `~/.gemini`. It uses your sign-in but has its own MCP configuration, hooks and custom agents. Pi supplies the global instructions and skill list. The provider leaves the global rules and skills in `~/.gemini/config` out of this view and excludes workspace skills under `.agents/skills/` that Pi already lists. Standalone `agy` still reads your configuration directly.

Antigravity reads the real project directory during chats, so it can also load a project's `AGENTS.md` as a workspace rule. Model discovery and sign-in use a separate directory and the standard agent.

### One turn, with a tool call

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

While Pi runs a tool, Antigravity waits on that MCP call for up to 60 minutes. If you send a message while the tool runs, the provider sends it as a user message on the same turn before returning the tool result. The model sees your instructions separately from the tool output.

### How Pi's tools reach Antigravity

The provider serves Pi's active tools from an authenticated MCP server inside the Pi process. Pi executes the calls, so Pi's hooks and permission extensions apply to them. Each Antigravity process lists that server in its private `mcp_config.json`, and every tool is declared to the model with its own schema. `doctor` names any Pi tool the bridge cannot offer and why.

Antigravity's own built-in tools, such as `run_command`, `read_file` and `invoke_subagent`, are also available by default, and a note in Antigravity's system prompt asks the model to prefer Pi's tools. The `nativeTools` setting can drop the note, deny the built-in tools or remove them, as described in [Settings](#settings).

### The next turn: resume or rebuild

Antigravity keeps each conversation in its own database under `~/.gemini/pi-antigravity-acp/conversations`. The provider records which conversation holds which part of a Pi session's history, so a new prompt continues exactly the history Pi selected:

- The provider reuses a running conversation when its history matches, or resumes it after a restart. Each conversation gets the same private directory path on restart, so Antigravity can find uploaded files and reuse its cached prompt. Each launch creates the directory from scratch with fresh MCP credentials.
- After `/fork`, `/tree` navigation, compaction or an edit, the provider copies the longest matching part of the selected history into a new conversation and imports the rest from Pi. The copy has its own files for uploaded media and large tool results. The original conversation stays intact.
- When importing a tool result that exceeds Antigravity's 48 KiB inline limit, the provider attaches the full output as plain text to the original tool result. It counts toward the conversation's context window but takes no space in your next message.
- Historical tool calls are never run again. A call with no selected result is recorded as an error that says no result was present. A result whose call is outside the selected history, a permission decision, and another provider's thinking are kept as labeled text. Antigravity's content filter can block a Claude reply that draws on a message holding such labeled thinking.

Pi records the text, tool calls and results of Antigravity's replies. A native copy also preserves Antigravity's thoughts and built-in tool steps. If a matching conversation cannot be copied, Pi shows a notice and the provider imports the affected messages from Pi's history. A parallel tool batch imported this way lists its results in call order, followed by any messages you sent while the tools ran.

The provider uses `agy` 1.6.4 on Apple silicon macOS. After updating the provider, run `/reload` in each open Pi session. If the upgrade changes the runtime, the first prompt rebuilds the selected history from Pi because the provider only copies native records from the same storage version. `/antigravity-acp doctor` shows the runtime and the most recent history operation.

### Context window and compaction

The provider gives Pi a **766,000-token context window** and sets `AGY_CLI_AUTO_COMPACT_OVERRIDE=786432` for its own `agy acp` processes. This leaves Pi about 20,000 tokens to account for estimation errors and compact first. The provider sets this value regardless of your shell settings. You can configure standalone `agy` separately.

Pi can compact between a tool call and the model's next reply. When that happens, the provider cancels the waiting Antigravity prompt and continues from Pi's summary and the messages Pi kept, including any completed tool results.

The provider checks every prompt and set of tool results before sending them. It starts with Antigravity's last measured token count, then estimates new text, media and the formatting of messages and tool calls. Until the first measurement, it also budgets for the agent prompt and Pi's tool declarations. An import can reach the limit sooner than a conversation Antigravity has already measured.

If the estimate exceeds the window, the provider reports a context overflow to Pi. It also checks for truncation and native summaries before it passes a tool call to Pi or accepts a reply. If Antigravity has shortened the history, the provider rejects the affected call or reply and reports the overflow. Pi can then compact and retry from its own history. If automatic compaction is off, use `/compact`.

Antigravity limits a single user message to 191,985 bytes of text, including any Pi instructions sent with it. If the combined text would exceed that limit, the provider adds the user messages to the conversation first and sends a short continuation. It attaches any individual message over the limit as plain text. The full text counts toward the context window.

## Install

This fork is not published to npm. The npm package `pi-antigravity-acp-provider` is upstream's and does not include these changes. Clone the fork into Pi's extension directory, where Pi discovers it:

```bash
git clone https://github.com/w-winter/pi-antigravity-acp-provider.git ~/.pi/agent/extensions/pi-antigravity-acp-provider
cd ~/.pi/agent/extensions/pi-antigravity-acp-provider
npm install
```

Then start Pi, or run `/reload` in a running one. To load the extension for a single run instead, start Pi from the checkout with `pi -e ./extensions/index.ts`.

In Pi:

1. Optionally run `/antigravity-acp setup` for a runtime and sign-in check.
2. Run `/login`, choose **Sign in with an account**, then **Google Antigravity (ACP)**.
3. If needed, wait while the provider downloads and verifies Google's `agy` release. Pi shows progress. The extracted binary is about 313 MB.
4. Complete the Google login in the browser.
5. Run `/antigravity-acp setup` again to check the sign-in over the network and discover models.
6. Run `/model` and select one of the `antigravity-acp` models.
7. Press **Shift+Tab** to choose the reasoning effort. Only the levels Antigravity advertises for that model are offered.
8. Send a prompt. The default permission mode is `yolo`, so Antigravity's built-in commands and edits can run without confirmation.

The provider uses the Google sign-in that `agy` saves, in `~/.gemini/antigravity-cli/` or the macOS login keychain, so `agy` and this provider share one Antigravity account. Pi stores only a non-secret configured marker. For an API key instead, choose **Enter an API key** and then **Antigravity Gemini API key** in `/login`, or set `GEMINI_API_KEY` before starting Pi.

Pi launches `agy` from the provider's own verified copy in `~/.local/opt/pi-antigravity-acp/` and ignores any `agy` on your `PATH`. The provider checks the downloaded archive's SHA-512 and the binary's SHA-256, starts the binary as `agy acp` with its own conversation store and with `agy`'s self-update turned off, and verifies the binary again whenever the file changes. Newer official releases stay pending until a provider update qualifies them, as [Runtime updates](docs/RUNTIME-UPDATES.md) describes.

Standalone Pi builds also need Node.js to run the ACP supervisor. The provider looks for `node` or `nodejs` on `PATH`, or uses the executable that `NODE` names. It uses the CA bundle that `SSL_CERT_FILE` names, or a readable system CA bundle when that variable is unset.

Loopback MCP traffic is exempted from proxies in the ACP child environment. Explicit `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (and lowercase variants) are preserved. On macOS, when none are explicitly set, the provider passes the system's enabled HTTP proxy settings to the child. Set `PI_ANTIGRAVITY_ACP_PROXY` to an absolute HTTP or HTTPS proxy URL to override the child's proxy settings. The override applies only to the child process and is never logged. Existing `NO_PROXY` lists and TLS certificate overrides are kept.

### SSH and headless Google login

When Pi is running over SSH, or on Linux without `DISPLAY`/`WAYLAND_DISPLAY`, `/login` automatically uses a manual browser relay:

1. Pi prints the Google authorization URL instead of trying to launch a browser on the server.
2. Open that URL in a browser on your local machine and finish Google sign-in.
3. Google redirects to an Antigravity loopback URL. The page may show a connection error because `127.0.0.1` refers to your local machine; copy the **complete final URL** from the browser address bar.
4. Paste that URL into Pi. The provider validates its host, port, path, and OAuth state, then relays it to Antigravity's loopback listener on the server. An SSH port-forward is not required.

Set `PI_ANTIGRAVITY_ACP_OAUTH_MODE=manual` to force this flow, or `PI_ANTIGRAVITY_ACP_OAUTH_MODE=browser` to force normal browser launch. OAuth URLs and callback codes are kept in a private temporary directory only for the duration of login and are never logged or persisted by this package.

## Features

- Select Antigravity's Gemini and Claude models from Pi's model menu, with each model's advertised effort levels on Shift+Tab. Gemini and Claude models draw on separate quota limits, so a session can switch to Claude when the Gemini limit runs out and keep its Antigravity conversation.
- Run Pi's tools during Antigravity conversations, for up to 60 minutes per call.
- Steer the model while a Pi tool runs, within the same turn.
- Continue Pi forks, `/tree` branches, compacted sessions and reopened sessions from the history Pi selected.
- Let Pi compact before Antigravity replaces a conversation's history with its own summary.
- Keep, discourage, deny or remove Antigravity's built-in tools, and choose whether a custom agent runs.
- Read Antigravity quota without a model turn, from a command or from other extensions.

### Attach PDFs, audio or video

Select an Antigravity model and run `/antigravity-acp attach` once per file. Then send your question as a normal message. The entire argument is the path, including any spaces. For example:

```text
/antigravity-acp attach ~/Downloads/screen recording.mp4
/antigravity-acp attach ~/Downloads/narration.wav
Which screen changes happen before the narrator mentions the settings menu?
```

For a PDF, install `qpdf` on `PATH` and use a file that opens without a password. For example, run `/antigravity-acp attach ~/Downloads/brief.pdf` and ask about a page. Audio and video require `ffprobe` from FFmpeg. Supported formats are PDF, WAV, MP3, M4A, AAC, FLAC, OGG, MP4, MOV and WebM.

The provider checks the page count or duration locally and sends the original bytes. Each file can be up to 20 MiB. The complete ACP request, including base64 data, must fit in 32 MiB. The selected model determines which formats it can interpret.

The model can also request a file with `attach_media`. Pi asks you to confirm the path before upload, even in `yolo` mode. Antigravity's built-in tools follow the separate [native tool policy](#antigravitys-built-in-tools).

Pi saves the attachment in the session so it can replay the original bytes even if you edit or move the file. Other providers receive the attachment label. Treat the session file and its forks as copies of the media when sharing them.

## Settings

Settings live in `$PI_CODING_AGENT_DIR/antigravity-acp-provider/config.json`, where `PI_CODING_AGENT_DIR` defaults to `~/.pi/agent`:

| Key | Values | Default |
|---|---|---|
| `permissions` | `default`, `auto_edit`, `yolo` | `yolo` |
| `runtimeUpdates` | `automatic`, `notify`, `manual`; see [Runtime updates](docs/RUNTIME-UPDATES.md) | `automatic` |
| `toolActivity` | `off`, `compact` (one line when an Antigravity built-in tool starts, or when Antigravity rejects a Pi tool call), `full` (every update and its details) | `compact` |
| `nativeTools` | `preferMcp`, `all`; experimental: `blocked`, `none` | `preferMcp` |

Records of the Antigravity conversations each Pi session uses are saved beside the config in `native-sessions.json`, with receipts in `native-history/` and a log of history operations in `history-events.jsonl`.

### Antigravity's built-in tools

Antigravity can omit Pi tools when their schemas and other customizations exceed its 20,000-token budget. After a completed turn, the provider checks the tools in the last model request and warns you about newly missing tools. Run `/antigravity-acp doctor` to see which tools are missing. Check their schemas or disable tools you don't need.

`nativeTools` controls Antigravity's built-in tools, such as `run_command`, `read_file`, `edit_file`, `invoke_subagent` and `search_web`, and chooses which Antigravity agent runs:

| `nativeTools` | Agent | Built-in tools | Antigravity's system prompt |
|---|---|---|---|
| `"all"` | Antigravity's standard agent | available | unchanged |
| `"preferMcp"` (default) | Antigravity's standard agent | available | unchanged, plus a note asking the model to prefer the MCP tools |
| `"blocked"` (experimental) | Antigravity's standard agent | declared, with a hook to deny calls | unchanged, plus a note that the built-in tools are disabled |
| `"none"` (experimental) | the provider's own agent | default tools omitted | replaced by a one-line agent prompt |

> [!WARNING]
> **Use `"preferMcp"` (recommended) or `"all"`.** These are the two supported modes. We test both with a signed-in Antigravity account for each runtime release.
>
> **`"blocked"` and `"none"` are experimental and not recommended.** We test them offline only. Their behavior on `agy` 1.6.4 is unverified. If you choose to try either mode, you do so at your own risk.
>
> Both modes use a hook to deny every built-in tool. `"none"` also selects a custom agent with `agy acp --agent`. The [Antigravity terms](https://antigravity.google/terms/) permit supported hooks and custom agents. [Google forum support left the case of denying every built-in tool unresolved](https://discuss.ai.google.dev/t/section-6-b-custom-agent-or-hook-that-denies-agys-built-in-tools-permitted-customization-or-the-stripped-runtime-case/212704/3). Two users reported suspensions while using custom agents over ACP: [one with OpenCode](https://discuss.ai.google.dev/t/antigravity-access-suspended-while-using-agy-acp-with-a-custom-agent-and-systemprompt-append-from-opencode-which-part-is-not-allowed/210892) and [one with default components disabled](https://discuss.ai.google.dev/t/antigravity-cli-disabled-for-tos-violation-while-run-through-acp-google-ai-ultra/211712). The cause of each suspension is unknown. A [forum moderator described a one-appeal limit](https://discuss.ai.google.dev/t/antigravity-access-restricted-before-the-nov-30-terms-update-appeal-already-filed/208552) and permanent suspension for a repeat violation.

With `"preferMcp"`, no hook runs and the built-in tools stay available. The provider appends a note to Antigravity's system prompt that tells the model to use the MCP tools instead of built-in tools that do the same job. It builds the note from the tools that the session declares. The note names whichever of Pi's `read`, `edit`, `write`, `bash` and `powershell` tools are declared, next to the built-in tools they replace, and recommends Pi's `codemode` tool for batching tool calls when that tool is declared. It also tells the model to keep following Antigravity's guidance on reading and searching, using the MCP tools' own parameters. A built-in tool the model still chooses runs normally. Its steps exist only in Antigravity's conversation, so Pi's hooks don't see them, Pi's history doesn't record them, and a rebuilt conversation lacks them.

In `"blocked"` mode, the model still sees the built-in tools. The provider appends a note asking it to use MCP tools instead. In `"none"` mode, the custom agent sets `excludeDefaultComponents` to omit the default prompt sections and built-in tools. Both modes use a `PreToolUse` hook to reject calls whose names do not start with `mcp_`. This includes the task and resource helpers that Antigravity adds even for custom agents.

Custom agents have also cost more quota: [agy 1.5.17 charged custom-agent sessions four times the Gemini quota per token](https://github.com/google-antigravity/antigravity-cli/issues/1890) until Google reverted the change on November 30, 2026. `/antigravity-acp doctor` shows the setting and which agent it runs. Any other value fails the request with an error that names `config.json`. The setting applies from the next prompt, which rebuilds the conversation under the new setting.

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

`logout`/`account` runs Antigravity's own logout and empties `native-sessions.json`. Because `agy` and this provider share one sign-in, sign in again afterwards with either one. Antigravity's own conversation files stay on disk. Run Pi's `/logout` afterward to remove the Pi credential marker, then `/login` for the new account. `update` checks Google's `agy` release manifest and installs the qualified release if it is missing.

On first use of a custom Pi profile without a config, existing permission and update settings are copied from the default agent directory. Existing custom configs are never overwritten, and saved sessions are not copied. **Custom Pi profiles do not isolate Antigravity accounts or managed runtimes:** Antigravity's credentials and runtime installation remain in their shared locations.

### Prompt cache

Run `/antigravity-acp status` or `/antigravity-acp doctor` to compare cache reads on the first model request with totals for the whole turn. A turn can start with a cache miss and still show a high overall hit rate if later requests reuse the prompt after tool calls.

For a per-turn record, filter `history-events.jsonl` for `stage: "prompt"`:

```bash
jq 'select(.stage == "prompt") | {at, cliVersion, model, history, reason, warmMiss, idleSeconds, firstInput, firstCacheRead, input, cacheRead}' \
  "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/antigravity-acp-provider/history-events.jsonl"
```

`history` is `new` for an empty conversation, `warm` for a running one, `resume` for a reopened one or `materialize` for a copy or import. `warmMiss` explains why a running conversation could not continue. `reason` explains a rebuild. Neither field describes the model's cache decision.

`firstInput` and `firstCacheRead` count fresh and cached input on the first model request. `input`, `cacheRead` and `cacheWrite` count fresh input, cache reads and cache writes across the turn. A missing counter is `null`, whereas `cacheRead: 0` means Antigravity reported no cached tokens. The percentage is the share of input tokens read from cache.

For `warm` and `resume`, `idleSeconds` measures the time since the previous turn finished. To see why the provider closed an idle process, look for an `eviction` event with the same `nativeSessionId`. Its reason is `idle` for a timeout or `capacity` when another session needed the slot. A `native-context-loss` event records whether Antigravity truncated the input or replaced history with a summary.

### Quota

`quota` shows each Antigravity quota group with the remaining percentage and UTC reset time of each limit, then this Pi process's token totals. The provider reads the quota with `agy usage --json`, which runs no model turn, and caches the result for 60 seconds. Other Pi extensions can request the same snapshot:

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

### Models

The model catalog comes from `agy acp`. Each model's effort-qualified IDs become one Pi model whose thinking levels are exactly the levels Antigravity lists for it. Antigravity's plan-and-execute orchestrator models are not offered, because the provider's history and context checks assume one model per turn; Pi subagents can pair planner and executor models instead. The last discovered catalog is saved in Pi's model store and restored at the next startup, so newly advertised models stay selectable before the network refresh finishes. Gemini Helium and Gemini 4 Neon are also in the offline catalog for cold startup. A listed model can still fail because of plan eligibility, staged rollout, or backend availability. If one returns `Requested entity was not found`, check access in the official Antigravity app or CLI with the same account and use another advertised model meanwhile.

## Reliability

A prompt has no limit on its total duration. Streaming progress resets a 10-minute idle window. While an Antigravity tool runs, Antigravity waits on a Pi tool, or a permission request is open, the idle window is 60 minutes instead. Antigravity waits just as long for a Pi tool call. Cancellation sends `session/cancel`, answers the tool and permission requests Antigravity is waiting on, and closes an unresponsive agent after a 1.5-second grace period. The interactive permission broker has a two-minute response limit. Integrations can override `promptIdleTimeoutMs` and `promptWorkIdleTimeoutMs` in connection options with positive finite durations.

If the ACP prompt ends while Pi is still executing a tool, the provider releases the abandoned ACP requests. A late Pi result then becomes part of the history rebuilt for a new prompt. The tool does not run again. Cancellation remains available. When a message arrives with only a permission decision pending, the provider has no tool result to attach it to, so it ends the waiting turn and the next prompt rebuilds the history with your message in it.

The provider keeps up to four idle Antigravity processes for reuse, each for five minutes. Set `PI_ANTIGRAVITY_BINDING_IDLE_MS` before starting Pi to change the idle timeout in milliseconds. Keeping a process open does not extend Google's cache lifetime. A process with a running prompt or an open tool or permission request stays open until that work ends. A closed process's conversation can be restored later.

System instructions travel separately from conversation history. If the instructions alone cannot fit alongside the short continuation, Pi reports an error and asks you to shorten them. ACP has no mid-prompt system-update request, so an instruction change received with tool or permission results finishes the existing prompt under its original instructions. The next prompt rebuilds the selected history and sends the new instructions with it.

If Antigravity requests account verification, Pi reports an authentication error. Open `agy`, complete verification and retry the request in Pi.

When Antigravity reports that the account's quota is exhausted, the turn ends with `stopReason: "error"` and `Antigravity quota exceeded for <model>. Resets at <ISO 8601 time>.` (the reset part is omitted when Antigravity gives none). Pi does not retry quota errors automatically. The model path can also refuse requests with HTTP 429 `RESOURCE_EXHAUSTED` while plan usage looks healthy. Antigravity then retries indefinitely. The provider tolerates two such retries per inference and 15 seconds of announced retry delay in total, then fails the turn with a `quota` error that reports the retry count and next delay, and closes the agent process so the retry loop stops.

A user message such as `/plan`, `/usage` or `/logout` reaches the model as text: the provider puts an invisible U+200B before those three commands, and before any slash that starts the message, so the Antigravity server does not run them. The marker is removed before the model sees the text.

During browser authentication, Chromium may write `Opening in existing browser session.` to the ACP process's inherited stdout. The transport ignores only that exact line and reports its count in `doctor`; any other non-JSON output is a protocol error.

## Security boundary

This launches a full coding agent with your OS privileges. **The default `yolo` mode permits Antigravity's built-in commands and edits without confirmation.** In `yolo` mode the provider starts `agy` with `--dangerously-skip-permissions`, which a running process cannot drop, so switching between `yolo` and a prompting mode restarts the affected Antigravity processes. Use `/antigravity-acp permissions default` for confirmation prompts. Do not rely on the experimental modes as a sandbox. If the denial hook fails to run, Antigravity can allow the call. The provider advertises no ACP filesystem or terminal client capabilities, yet Antigravity's built-in tools still read, write and run commands with your privileges. Pi's hooks govern Pi's tools, which reach Antigravity through the MCP bridge; Antigravity's built-in tools remain governed by Antigravity's policy and ACP permission requests. New and restored sessions must advertise and confirm the requested permission mode. Unsupported or failed mode changes and unexpected mode-change notifications close the affected session. `doctor` distinguishes the requested mode from each live connection's confirmed mode.

## Differences from upstream

This comparison uses [upstream `pi-antigravity-acp-provider` at `91ec299`](https://github.com/zacbemis/pi-antigravity-acp-provider/tree/91ec2994cbf7de6d0140ce8f5f1f0604a0b98adf) as its reference. The authenticated MCP bridge for Pi's tools, the permission broker and its scoping to Antigravity turns, the quota event API, error diagnostics, per-model thinking levels, subcommand autocomplete and the SSH login relay are present in both. The fork took several of them from upstream.

### Runtime and sign-in

- Runs `agy acp` from a provider-managed copy of `agy` 1.6.4 on Apple silicon macOS. Upstream runs Google's standalone ACP server by default, from an Ed25519-signed runtime catalog covering Linux, macOS and Windows, and offers the installed `agy` CLI as an experimental second provider without managed updates, quota, account changes or restoring sessions across restarts.
- Shares the `agy` CLI's Google sign-in. Upstream keeps a separate Google login for each Pi profile.
- Reads quota with `agy usage --json`. Upstream sends Antigravity's `/usage` command to a short-lived ACP session.

### History and branching

- Continues Pi forks, `/tree` branches, compaction and reopened sessions from Antigravity's own conversation records: it resumes a conversation whose records match the selected history exactly, or copies the longest matching part and imports the rest as structured messages, tool calls and results. When the selected history no longer matches its saved session, upstream starts a new session and replays Pi's history as text within a 180,000-byte prompt budget, trimming history that does not fit.
- Never runs historical tool calls again, and keeps each branch's conversation unchanged when another branch is rebuilt.
- If Pi compacts while Antigravity waits for a tool result, the fork rebuilds the conversation before the next reply. [Upstream](https://github.com/zacbemis/pi-antigravity-acp-provider/pull/177) lets the waiting prompt finish, omits its outdated token count and rebuilds on the following request.

### Context window

- Checks every prompt and set of tool results against a 766,000-token window so Pi can compact before Antigravity does. Upstream defaults to 450,000 tokens, accepts any configured value up to 1,000,000, and has no check between Pi's compaction points.

### Pi's tools and Antigravity's built-in tools

- Lists the Pi tool server in each process's private `mcp_config.json` with a 60-minute call timeout and declares every Pi tool with its schema. Upstream sends the server with the session, where calls time out after 180 seconds. It adds a parameter guide for tools that load on demand and caps Pi's built-in bash at 150 seconds even when the model omits the timeout.
- Offers `nativeTools`: `all`, `preferMcp` (a system-prompt note asks the model to prefer Pi's tools), `blocked` (a hook denies every built-in call on the standard agent) and `none` (a lean custom agent without Antigravity's default prompt or built-in tools). Upstream configures tool filters on the standalone server through `enabledTools` and `disabledTools`.

### Steering

- Uses ACP steering to send your message on the running turn before returning the Pi tool result. Upstream cancels the running prompt and sends the message as a new request, with the tool result included as text.

### Models

- Offers Antigravity's Claude models with their effort levels as Pi thinking levels. Upstream groups effort levels only for Gemini models.
- Hides Antigravity's plan-and-execute orchestrator models.

### Diagnostics and distribution

- Installs from a clone of the fork. Upstream publishes to npm.
- Removes the standalone server's signed catalog, its publishing workflow, its native-history harness, and the planning documents that described the earlier Gemini CLI design.

### Changes developed separately upstream

Upstream also has capabilities that this fork has not incorporated:

- The standalone ACP server backend and its signed runtime catalog, including Linux, Intel macOS and Windows support.
- A separate Google login for each Pi profile.
- Answering Antigravity's own question prompts through Pi's selectors and text inputs.
- An early Pi `start` event before runtime setup, and private debug logs of phase timings under `PI_ANTIGRAVITY_ACP_DEBUG=1`.
- A configurable `contextWindow`.

## License

MIT
