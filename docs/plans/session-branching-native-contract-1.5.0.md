# Antigravity ACP 1.5.0 native history qualification

**Status: local qualification passed for the tested 1.5.0 record families, including the provider's own importer and native store.** The selected approach is offline SQLite materialization followed by ordinary ACP restore. The run manifest records the exact executable and descriptor hashes for Apple silicon macOS. `src/acp/native-history.ts` implements these rules, and `src/acp/native-contract.ts` lists the qualified runtime build. Authenticated backend acceptance is recorded separately in the live qualification suite.

## Reproduce the test

Run `npm run test:native-history` using the inputs in [Maintenance](../MAINTENANCE.md#native-history-qualification). Both model inference and MCP tool executions use a loopback fixture in a synthetic home. The suite creates its own conversation IDs, records actual HTTP model requests, and keeps the resulting SQLite databases.

The expanded run on Node 24.22.3 passed 21 checks. Its evidence is in `/Users/ww/antigravity-acp-context/experiments/runs/native-history-1.5.0-2NjAJj/`. Read `assertions.json` for the checks and `model-requests.jsonl` for the structured requests. The earlier run `native-history-1.5.0-N97Pgf` records the split-record interleaving failure.

## What passed

- Restarting under the same ID preserved the completed tool exchange in the next model request. The tool executed once.
- A new identity restored the four-step checkpoint, accepted its first new input, and reopened with its own continuation. The parent retained its own continuation, and its database rows did not change during child operations. The same checks passed through ordinary ACP `session/load` and `session/resume`, using a checkpoint created by ACP and leaving the parent sidecar behind.
- The runtime accepted consecutive user messages, assistant text, images in user input and tool results, call IDs and arguments, a successful tool result, a recorded tool error, and an explicit missing-result error. The direct harness accepted both a fresh import and an import appended to a copied prefix. ACP loaded and resumed the fresh import. No historical call executed.
- A filename-only SQLite clone initialized. Sending its first new input yielded `failed to send input to trajectory: cascade ID mismatch` in stderr before any inference. The harness and the ACP adapter both logged this diagnostic for the demonstrated identity error.
- ACP imported projections ending at a user message, tool call, tool result or assistant reply. It also imported a compaction summary and the selected tail. The discarded future was absent from every outgoing request. Selecting just one result from a two-call batch preserved that result's ID and gave the other call an explicit missing-result error. Neither call executed.
- ACP restored partial assistant text from an `ERROR` planner record. The initial experiment found that the model request omitted the dedicated thinking field. Encoding recoverable foreign thinking as attributed assistant text kept the content next to the partial text and avoided making any claim about a Gemini thought signature.
- A SQLite backup taken while a model request was blocked preserved the completed step rows in the fixture. The test observed the ACP adapter and native harness before signalling the production supervisor. After the supervisor exited, `ps` reported no live member in the adapter's process group. The source reopened. This exercises one macOS cancellation path. Snapshot dependency consistency still needs broader evidence.
- A file-backed MCP result used a relative location under the conversation's `brain` directory. Copying the referenced bytes and updating the typed `Step.mcp_tool.result_uri` field gave the child its own file. The child request referenced the new path after the parent file changed. An unrelated parent file was absent from the child.

## Observed native record rules

The independent checkpoint test updates `trajectory_meta.trajectory_id` and `trajectory_meta.cascade_id`, both copies of `source_trajectory_step_info.{trajectory_id,cascade_id}` in `steps.metadata` and `steps.step_payload`, and `trajectory_metadata_blob.data.root_conversation_id`. User text, tool arguments and tool output retain the original UUID. The experiment leaves opaque generator metadata unchanged. `identity-census.json` records other UUID occurrences that still need classification.

The structured import fixture writes a minimal trajectory header and emits matching metadata and payload for each user input, planner response and MCP result. It uses `DONE` for successful results and `ERROR` with explicit error text for failed and missing results. A direct `CANCELED` step rendered the runtime's generic cancellation text instead of the fixture's missing-result message. The field encoder and the independently specified expected histories are available in the test source and artifacts.

For the separately tested native importer, `initialTrajectory` accepted base64-encoded Zstandard-compressed `gemini_coder.Trajectory` bytes. Raw and gzip-compressed encodings failed with a decompression error. This is direct-harness evidence only. The ordinary ACP adapter has no demonstrated way to supply that field.

## Parallel result order and caching

The parallel fixture uses two calls with the same name and arguments but different IDs and results. Both pairs reach the model intact when the fixture stores results in call order. When it stores the same results in reverse order, the first call and its result disappear from the outgoing request. The Zstandard importer reproduces the same loss. Other representations could preserve reverse order, but this experiment tested only these two.

The approved exception applies only to imported results in a completed, contiguous parallel batch with one result per call ID. Write those results in call order. Leave original Pi records, call order, intervening messages, partial batches and verified native prefixes unchanged by this rule. Pi's normal parallel loop already emits results in call order: it awaits `Promise.all` in `packages/agent/src/agent-loop.ts::executeToolCallsParallel` and emits the returned array in order.

The test compared actual requests and found identical prior `contents` for the two imports. The ordering rule belongs after native-prefix selection, so it cannot trigger a rebuild of an otherwise reusable prefix. This test has no Google cache telemetry. The live qualification should record cached input tokens where the backend reports them and check for avoidable reconstruction independently of cache hits.

## Imported assistant block order

The interleaving fixture selects text, a tool call, more assistant content, and then the matching tool result. One planner record retained all content and both IDs, but Antigravity emitted all the text before its tool call. Splitting the planner records kept the text order and dropped the call and result. Antigravity also grouped the text before the call when the loopback model originally emitted text, a call, and more text in one response. This happened during the original turn and again after reopening.

The approved encoding uses one native planner record per imported assistant message. Text and attributed thinking keep their relative order ahead of the tool calls, which retain their own order and IDs. The model request contained the complete text, the call, its paired result and the next live input. The tool execution count stayed unchanged. Apply this encoding only after selecting the reusable native prefix. The original Pi history remains authoritative for selection and reuse.

## Later cuts and additional record families

The later-cut test on 1.5.0 found that generator metadata at index 1 changed after the parent continued, even though the four original step rows were unchanged. The retained checkpoint produced the same selected model history after the parent continued, with no tool replay. A receipt over the step rows alone cannot prove that the current database still contains the checkpoint. Choosing what to retain in production needs separate evidence.

For batches reconstructed from Pi records, place any user steering within a completed tool batch immediately after that batch's results, in its original relative order. Apply the transformation only when every call has exactly one matching result before the next assistant message. The import test preserved the tool call, its result, and the user message, with no replay. The exact-order control in `native-history-1.5.0-i2TOwa` omitted the call and result. Original Pi records and verified native prefixes retain their existing order.

The expanded run in `/Users/ww/antigravity-acp-context/experiments/runs/native-history-1.5.0-zfZrZl/` passed 29 checks before the inline image check failed. A cut from a later snapshot matched the checkpoint's prior request contents in the tested generator mutation case. A separate native compaction fixture restored original messages before a checkpoint and the summary after it. To cut before the checkpoint, the test excluded the generator row associated with it. The native subagent fixture used independent root and nested databases and rewrote the typed sidecar and file references. The child retained the historical subagent reply, and the source databases were unchanged. ACP stripped the synthetic thought signature on restore and preserved its assistant text. Identical native calls mapped to distinct model IDs through MCP conversation and step metadata. A separate test imports results in reverse order.

For user messages that already need import, write one native input record per Pi message. Preserve the relative order of text blocks and the relative order of images. Antigravity emits the text before the images, as it does for ordinary ACP input. The approved encoding keeps the message boundary and image bytes. The split control preserves block placement at the cost of three model-visible user records. See `user-media-order.json` for the compared requests.

An invalid native cut with a call but no terminal result can reach inference and silently omit the call. Treat a verified call/result closure as a precondition for publishing a cut. When Pi contains no selected result, use the separately qualified explicit missing-result error. The filename-only clone test covers a distinct failure: the first input produces a cascade ID mismatch and no inference. A transport timeout alone cannot establish either cause.

ACP loaded and resumed a preserved ACP-produced prefix with an imported remainder. Both requests included the copied exchange and the imported records, and neither replayed any historical tool. The fresh import and prefix import share the same encoder.

## Gate evidence and production boundary

The final loopback run passed 37 checks. Evidence is in `/Users/ww/antigravity-acp-context/experiments/runs/native-history-1.5.0-u7OleR/`. The last two checks run the bundled production `importRecords` and `NativeHistoryStore`: ACP restored an import with reordered parallel results, moved steering, a missing-result error, a permission note, an orphan note and images, and a copy of an ACP-created conversation with an imported tail. Neither executed a historical tool. The suite covers the six local gate categories:

| Gate | Evidence |
| --- | --- |
| Q0 | Hash-pinned binaries and descriptors, synthetic home and workspace, and loopback model and tool endpoints |
| Q1 | Same-ID restore retains one completed exchange with one tool execution |
| Q2 | Independent root and nested copies preserve typed references and file dependencies, and parent and child reopen without sharing their futures |
| Q3 | Fresh import and copied-prefix-plus-import both load, prompt, and resume through ACP with complete structured fixture content |
| Q4 | Historical and partial cuts, later-row mutation, compaction, foreign and interrupted content, call pairing, media, cancellation, and destination configuration |
| Q5 | A mismatched identity emits a precise diagnostic before inference. A cut without a result closure reaches inference but silently drops its call. |

When Pi supplies a result without its call, use an attributed, inert planner record with the original text, tool name, call ID, and image bytes. The test found no synthetic calls or responses and no additional executions. Mixed text and images in a paired result use Gemini's separate output and media fields, matching the native control.

ACP reports the requested model and permission mode through its configuration selectors before prompting. The test verifies the restored destination's cwd and mode in its own sidecar. It also compares the resulting model history with the selected prefix and imported tail.

The fixture results apply only to the tested runtime, platform, record types, and transformations. Reject unrecognized dependencies and identity layouts before writing a destination. A qualified Pi projection import can proceed when a native-only group cannot be carried and the projection is complete, with the required preservation diagnostic. Never grant a stale writer claim based on elapsed time. Treat a missing selected dependency as unavailable, an unproved writer boundary as busy, an unsupported record or runtime as unsupported, and filesystem or database access failures as I/O errors.

Authenticated backend acceptance and cache telemetry belong to the separate live acceptance tests in Section 9.5 of the implementation plan. The loopback suite cannot establish either.

## Live acceptance

`npm run test:qualify -- -t "session branching"` passed against the authenticated `gemini-3.8-flash-low` model on 2026-11-21. The evidence is `/Users/ww/antigravity-acp-context/experiments/runs/live-branching-1795295104195.json`, from the final code; an earlier run, `live-branching-1795293790384.json`, gave the same results. A forked child copied the parent's four-message native prefix, and the parent and child each recalled only their own later marker. A second branch from the same point copied the same prefix. Returning to the first branch resumed its original conversation without a new copy. After a runtime restart, both sessions resumed their own conversations. A full import of a compaction summary, a foreign-provider reply with thinking, a user image, and a parallel batch with one missing result produced correct answers for each element, and the destination recorded `ERROR` for the missing result and `DONE` for the other. The Pi tool executed once across the run. Only conversations the run created were removed.

The first live run found a record family the loopback fixture did not produce. Before calling a Pi tool, the live model opens the tool's schema file at `brain/<conversation>/mcp/pi-bridge/<tool>.json` with a native view-file step. Both that step's `absolute_path_uri` and the tool-call arguments contain the conversation ID, as `live-identity-census-1795293913.txt` shows for every field path. The copy now relocates `absolute_path_uri` and copies the file, as for `mcp_tool.result_uri`, and keeps the arguments unchanged as historical content. The view-file step embeds the file content in its `content` field.

Cache telemetry: later turns in each conversation read 13.1k to 13.5k of about 15.3k input tokens from cache. The first turn of each new conversation read none. Antigravity's system prompt includes `Conversation ID: <id>` and `Artifact Directory Path: .../brain/<id>`, so a new conversation's first request differs from its source's within the system prompt. The first turn after returning to the original branch also read none, and the next turn on that conversation, after a process restart, read 13.4k. The run does not show why the return turn missed.

## Harness compaction limit

Antigravity's harness compacts a conversation after an inference reports more context than its compaction limit: the next step is a checkpoint (step type 23) holding Antigravity's summary. The ACP server never sets the SDK's `CompactionConfig.token_threshold`, so the harness default applies, and ACP 1.5.0 has no session option for it. Probes with synthetic imported histories on `gemini-3.8-flash-low` found no compaction at 123,174 or 148,852 tokens and compaction right after a 160,615-token inference. The evidence is `/Users/ww/antigravity-acp-context/experiments/runs/compaction-threshold-probe.jsonl`. The provider reports a 148,000-token context window so that Pi compacts before Antigravity does.

## Antigravity ACP 1.5.2

The same suite passed all 37 checks against 1.5.2, with the provider's unchanged field numbers, table definitions and encoder. The evidence is `/Users/ww/antigravity-acp-context/experiments/runs/native-history-1.5.2-IprGSV/`. The executables were extracted from Google's darwin-arm64 archive, whose SHA-256 `123a16d5c40a8ac99e20f01a62b68dd860fd96b1c528dfb8eaa37ca8733d4845` matches the official ACP registry entry and the provider's signed runtime catalog. Once the provider's updater had installed that release, the live branching suite passed on it, with evidence in `/Users/ww/antigravity-acp-context/experiments/runs/live-branching-1795305460490.json`.

1.5.2 has its own contract, `agy-acp-1.5.2-darwin-aarch64-v1`. The suite qualified copies of conversations that 1.5.2 itself wrote. Copying a 1.5.0 conversation into 1.5.2 is untested, so after the upgrade each Pi session's first prompt imports its selected history in full.

The harness compaction limit did not change. On 1.5.2, `gemini-4-neon-low` compacted right after a 159,679-token inference, against 159,674 tokens on 1.5.0, and both recorded a 256,000-token working context. A Google AI Pro account recorded the same working context for Gemini 4 Neon, Argon and Hydrogen and Gemini 3.8 Flash.
