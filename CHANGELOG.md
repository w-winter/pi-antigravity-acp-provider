# Changelog

This file lists notable changes to this fork, newest first. The fork has no version numbers of its own, so changes are grouped by the date they landed on main. It started from upstream 0.1.21 ([`4e827f6`](https://github.com/zacbemis/pi-antigravity-acp-provider/commit/4e827f6)). Upstream's [release notes](docs/releases/) cover earlier history. Each entry says what was wrong or missing, then what the provider does now.

## 2027-01-01

### Added

- Pi warns when Antigravity reports a different model or reasoning level than requested. `/antigravity-acp doctor` and `/antigravity-acp status` show the last turn's results, and `history-events.jsonl` records each mismatch.

### Changed

- Antigravity runs multiple MCP calls from one turn serially. When `codemode` is declared, the `preferMcp` note now names that constraint and directs parallel calls through `codemode` with `Promise.all` or `Promise.allSettled`.

## 2026-12-24

### Added

- Attach local audio and video with `/antigravity-acp attach <path>` or approve a model's `attach_media` request. Attachments require `ffprobe` on `PATH`.
- `/antigravity-acp status` shows the last turn's cache reads alongside the history decision. `history-events.jsonl` records the counts and reasons per turn.

### Fixed

- Forks and tree moves could stop copying native history at the first upload. Reopening a conversation could also leave media pointing to a deleted temporary directory. The provider now copies the selected uploads and rewrites their paths in the new conversation.

## 2026-12-26

### Added

- Attach a PDF with `/antigravity-acp attach <path>` or approve an `attach_media` request. The provider uses `qpdf` to count pages and saves the document with the Pi session.
- Pi warns when Antigravity omits a tool that the bridge offered. `/antigravity-acp doctor` lists those tools.
- Status and doctor show first-request cache reads separately from turn totals. The history log records idle time, CLI version, process evictions and native context loss.

### Fixed

- Antigravity could silently cut off long user prompts. The provider now imports oversized input before asking for a reply, including steering received during tool calls.
- Account operations used a custom agent even in `preferMcp` mode. They now use the standard agent outside the project. An account verification notice now fails the turn with an `auth` error.
- An older Pi process could reset the shared CLI selection after an upgrade. Each release now uses its own selection record. `/reload` also replaces the in-memory provider when the pinned release changes.
- Antigravity could discard the leading Pi summary during a large history import. The provider budgets for message and tool formatting and reports a context overflow if Antigravity truncates or summarizes history.
- Restoring the same prompt sections after a model switch could force a full import. The provider restores Pi's built-in section order before comparing instructions.
- A different temporary directory on every launch changed Antigravity's system prompt. Reopening a conversation now recreates its private directory at the same path with fresh MCP credentials.
- Antigravity no longer repeats summaries of workspace skills that Pi supplies from `.agents/skills/`.

### Changed

- `agy` 1.6.4 prioritizes MCP tools over skill, workflow and subagent summaries from the same scope when they exceed the 20,000-token customization budget. It also corrects audio token estimates and skips individual tools with malformed schemas instead of failing the first prompt. Existing sessions rebuild from Pi's selected history on their next prompt.
- Live release tests cover `preferMcp` and `all`. The suite refuses to start with `blocked` or `none`. Both experimental modes remain available at your own risk and have offline test coverage only.
- Antigravity's system prompt repeated the global `AGENTS.md` and listed the global skills from `~/.gemini/config`, although Pi already sends its own instructions and skill list. Those skills also took room in Antigravity's 20,000-token customization budget, which also covers Pi's tool declarations. Each ACP process now leaves the global rules and skills out of its private view of `~/.gemini`. In a test with a real configuration, Antigravity's system prompt shrank from 67 KB to 40 KB. Standalone `agy` still uses them.

## 2026-12-23

### Changed

- Updated the ACP SDK to 2.15.0, the MCP SDK to 1.32.3 and the Pi development packages to 1.11.0. The dependency updates address advisories in `hono`, `minimatch` and `semver`.

### Fixed

- A slow check for new `agy` releases could delay Pi startup in every update mode. The check now runs in the background. If you reload or quit, the old session skips the notification. Adapted from [Zac Bemis's startup fix](https://github.com/zacbemis/pi-antigravity-acp-provider/pull/174).

## 2026-12-22

### Changed

- The provider runs `agy acp` 1.6.2 and raises Pi's context window from 492,000 to 766,000 tokens. It sets Antigravity's compaction threshold to 786,432 tokens on each ACP process, so you don't need a shell override. The first prompt after the upgrade rebuilds each session from Pi's selected history.

### Fixed

- Gemini Helium sometimes ignored messages sent while a Pi tool was running because they arrived as part of the tool output. The provider now uses ACP steering to send those messages as user input on the same turn.

## 2026-12-18

### Added

- **Gemini Helium.** The provider listed Helium from Antigravity's catalog as soon as Google enabled it, but Pi showed its cost as $0. A fresh install also could not select it before the first catalog refresh. Helium now has Google's published rates, which match Hydrogen's, and is in the offline catalog. Antigravity records the same 512,000-token compaction limit for Helium as for Hydrogen, so the 492,000-token window applies. The live tests run on `gemini-helium-low`.

## 2026-12-16

### Changed

- Compact tool activity added a thinking line for every Pi tool call, which Pi already shows. Every line ended in `in_progress`. Compact mode now adds a line only when one of Antigravity's built-in tools starts, or when Antigravity rejects a Pi tool call before it reaches Pi, and leaves out the `in_progress` status.
- Pi showed a notice after every rebuild that imported Antigravity replies, which includes most `/tree` moves, forks and compactions. The notice now appears only when a conversation matching the selected history could not be copied, so the provider imported those messages from Pi instead. `history-events.jsonl` still records every rebuild.

## 2026-12-14

### Changed

- The provider runs Google's `agy acp` 1.5.30 on Apple silicon macOS. The first prompt after upgrading rebuilds each session from Pi's selected history. The context window stays at 492,000 tokens.
- Adapted [nguyen-tran-100x's stream and bridge optimizations](https://github.com/zacbemis/pi-antigravity-acp-provider/pull/167). When several ACP messages arrive together, the provider copies the remaining bytes once per chunk instead of after every message. The MCP bridge prepares the tool list and name lookup once per bridge.

### Fixed

- Antigravity cut off imported tool output after 48 KiB, even when Pi had recorded the full result. The provider now attaches oversized output as `text/plain` to the original tool result. On the next prompt, sessions with oversized results rebuild from a matching point before the first affected result.
- A previous release's selection record could block an upgrade as if the installation were corrupt. The installer now verifies the new binary before changing the selection.
- An oversized partial ACP message after a complete one could go undetected until more data arrived. The provider now reports it immediately.
- Adapted [Zac Bemis's diagnostics for invalid tool arguments](https://github.com/zacbemis/pi-antigravity-acp-provider/pull/168). When a model sends invalid arguments, the bridge tells it which fields failed validation and what arguments the tool expects.

## 2026-12-10

### Changed

- Removed the `/gemini-acp` command alias and the copying of settings from `~/.pi/agent/gemini-acp-provider/config.json`. Both served users of upstream's earlier Gemini CLI provider, which this fork never had. `/antigravity-acp` is the only command.
- **`preferMcp` is the default.** Without a `nativeTools` setting, the model saw Antigravity's built-in tools beside Pi's with no guidance on which to use. Pi's hooks and history never see a built-in tool's steps. The default is now `"preferMcp"`, which keeps Antigravity's standard agent and its built-in tools and adds the note asking the model to prefer Pi's tools. Set `"nativeTools": "all"` to run without the note. The first prompt after the change rebuilds each conversation under the new setting.
- **A `preferMcp` note built from the session's tools.** The note named Pi's `read`, `edit`, `write` and `bash` tools even when the session did not declare them, gave the model no reason to prefer them, and left it unclear whether Antigravity's guidance on reading and searching still applied. The note now names only the declared tools, says that built-in tool calls skip Pi's hooks and history, and tells the model to keep following Antigravity's guidance through the MCP tools' own parameters. When `codemode` is declared, the note recommends it for batching tool calls.

## 2026-12-09

### Added

- **Runs on `agy acp`.** The provider ran Google's standalone ACP server, which replaced a conversation's history with its own summary somewhere between 149,000 and 161,000 tokens. It now runs `agy acp` from a verified copy of the `agy` 1.5.27 CLI release and reports a 492,000-token context window, the largest request size measured to stay below `agy`'s compaction point. The provider checks every prompt and every set of tool results against that window. A request that would pass it fails as a context overflow, so Pi compacts first.
- **Claude models.** Antigravity's Claude Opus and Sonnet models are offered with their effort levels as Pi thinking levels. They draw on a separate quota from the Gemini models, and switching a session to them keeps its Antigravity conversation. Antigravity's plan-and-execute orchestrator models are not offered.
- **Quota without a model turn.** `quota` and the quota event read `agy usage --json`.
- **Blocked and lean built-in tools.** `nativeTools` gains `"blocked"`, which keeps Antigravity's standard agent and denies every built-in tool call through a hook, so no custom agent runs. `"none"` now runs a lean agent without Antigravity's default prompt or built-in tools, which cuts Antigravity's own share of each request from about 10,000 tokens to a few hundred. An unknown value fails the request instead of choosing an agent.
- **Preferring Pi's tools without a hook or custom agent.** Keeping the model on Pi's tools needed the denial hook of `"blocked"` or the custom agent of `"none"`. `nativeTools` gains `"preferMcp"`, which keeps Antigravity's standard agent and its built-in tools, runs no hook, and appends a note to Antigravity's system prompt asking the model to prefer the MCP tools.
- **Pi tool calls of up to 60 minutes.** Antigravity ended a Pi tool call after 180 seconds and told the model it had failed. Each process now lists Pi's tool server in a private MCP configuration with a 60-minute call timeout, and every Pi tool is declared with its own schema.
- **Steering in the same turn.** A message sent while a Pi tool ran ended the parked turn and rebuilt the conversation. It now reaches the model with that tool's result, within the same turn.
- **Error diagnostics**, cherry-picked from upstream ([#134](https://github.com/zacbemis/pi-antigravity-acp-provider/pull/134), Yongzhao Chen). A failed turn carries an `antigravity-acp:error` entry in the assistant message's `diagnostics`, with the error code and, for quota errors, whether the account is exhausted or rate-limited.
- **Subcommand autocomplete**, cherry-picked from upstream (Zac Bemis). `/antigravity-acp ` completes subcommands and their options.

### Fixed

- **Thinking levels per model**, cherry-picked from upstream ([#129](https://github.com/zacbemis/pi-antigravity-acp-provider/pull/129), Daniel Nouri). Every model was offered the levels of whichever model was selected, so Carbon, Opus and Sonnet offered `xhigh`, which Antigravity does not list for them. Each model now offers exactly the levels Antigravity lists.
- **Startup model selection**, cherry-picked from upstream ([#113](https://github.com/zacbemis/pi-antigravity-acp-provider/pull/113), Zac Bemis). Before discovery finished, Pi could give a Gemini 4 model another model's thinking map and send a wrong effort ID. The provider now corrects the map from the discovered catalog. Neon is also in the offline catalog.
- **The permission tool appeared for every model.** The provider now declares it while an Antigravity model is selected and the permission mode is `default` or `auto_edit`. It refuses a permission request that arrives in `yolo` without making a tool call.
- **Turns waited on update checks.** With automatic updates, the first turn after the daily cache expired waited on Google's release manifest, and every turn hashed the 266 MB `agy` binary, about 140 ms each time. An installed release is now ready without a network request. The provider hashes the binary again only when the file changes.

### Changed

- Removed the standalone server's signed runtime catalog and its publishing workflow, its native-history harness, unused modules and exports, and the planning documents that described the earlier Gemini CLI design.
- Updated the ACP SDK from 2.6.0 to 2.12.1 and the Pi development packages from 1.5.2 to 1.8.0. The audit no longer reports critical or high advisories.

## 2026-11-23

### Fixed

- **`agy` started the user's own MCP servers.** Each ACP process now gets a temporary view of `~/.gemini` without the user's `mcp_config.json`. Pi's MCP servers reach Antigravity through the provider's bridge.

## 2026-11-22

### Added

- Qualified the standalone ACP server 1.5.2 for history reconstruction.

### Fixed

- **Account sessions wrote into the project.** Model discovery, quota and sign-in checks opened sessions with Antigravity's built-in tools, so the standalone server wrote `skills/system/run-workflow/SKILL.md` into the working directory. Those sessions now open without built-in tools.

## 2026-11-21

### Added

- **Forks and `/tree` branches continue from Antigravity's own records.** A Pi session whose history no longer matched its saved Antigravity session, such as a fork, a `/tree` branch or a compacted session, started a new Antigravity session and replayed Pi's history into it as truncated text. The provider now records which Antigravity conversation holds which part of each Pi session's history. It resumes a conversation whose records match the selected history exactly, and otherwise copies the longest matching part into a new conversation and imports the rest as structured messages, tool calls and results. Historical tool calls never run again.
- **`nativeTools`.** Setting `"nativeTools": "none"` turns off Antigravity's built-in tools and appends a short note to its system prompt saying that they are unavailable.

### Fixed

- **Antigravity compacted before Pi.** The provider reported a 1,000,000-token context window, but the standalone server replaced a conversation's history with its own summary somewhere between 148,852 tokens, which did not trigger it, and 160,615 tokens, which did. The provider now reports 148,000 tokens, so Pi compacts first.
