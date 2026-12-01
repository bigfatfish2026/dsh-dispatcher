# Internals

The footnotes to the README: the full config table, the event model, sweeps, and tool surfaces. For everyday use, read the [README](../README.en.md).

## Full configuration

```yaml
- id: dsh-dispatcher
  name: dsh-dispatcher
  config:
    defaultPreset: t1
    maxExec: 8
    maxQueued: 4
    allowedPresets: [t0, t1, t2, t3, t4, t5]
```

**Restart after changing it.** Values in `cordis.patch.yml` are read once when the plugin loads. Hot reload does not reliably push new values into sessions that are already running, and per-session restrictions (whitelists, deny lists) are especially prone to lagging behind. Expect a restart.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `stateFile` | string | `dispatcher/tickets.jsonl` | Ticket log path; relative paths resolve against `DSH_HOME` |
| `store.backend` | string | `jsonl` | Log backend. `jsonl` (default) is one event per line, append-only; `sqlite` stores the same events in a SQLite file (`node:sqlite`, WAL, transactions make one append all-or-nothing); `redis` is a name that fails loud at load instead of quietly falling back |
| `store.file` | string | empty | SQLite database file; empty means "next to the log" (`tickets.jsonl` → `tickets.db` in the same directory). Relative paths resolve against `DSH_HOME`; ignored by the `jsonl` backend |
| `snapshotFile` | string | empty | Read-only snapshot path; empty means "next to the log" |
| `snapshotEnabled` | boolean | `true` | Rewrite the snapshot atomically after every ticket commit |
| `snapshotRecentClosed` | number | `20` | Closed tickets included in the snapshot; `counts` still covers the whole log |
| `defaultPreset` | string | empty | Default preset, supplied by the profile; if neither profile nor registry gives one, opening a ticket is refused |
| `presetStrategy` | `llm` \| `static` | `llm` | `llm` asks a small model once; `static` uses the default preset |
| `classifyModel` | string | `deepseek/deepseek-flash` | Model for preset selection, as `provider/model` |
| `classifyEffort` | string | `off` | Reasoning level for that call; empty means the route default |
| `classifyTimeoutMs` | number | `30000` | How long selection may take before falling back to the default preset. group/ds spends 8s on reasoning alone at effort=low, so 8000 always lost |
| `commandHintModel` | string | `magpie/ustb-sal/deepseek-v4.1-flash` | Model for the one-line "does this ticket need commands?" judgement; the part before the first slash must be a provider id the host registered |
| `commandHintEffort` | string | `low` | Reasoning level for that judgement; the route declares no `off`, so the lowest level it accepts |
| `commandHintTimeoutMs` | number | `20000` | How long the command judgement may take; shorter than selection, but the same reasoning route, so 4000 was not enough |
| `geminiDecision.enabled` | boolean | `true` | Second layer of the command judgement: ask the local decision model after the strong-signal check and before the llm judgement. While off no request is made and the order is strong signal -> llm -> keyword table |
| `geminiDecision.baseUrl` | string | `http://127.0.0.1:3425` | magpie gateway; path `/v1/systemone` is fixed. The plugin never reads the API key |
| `geminiDecision.model` | string | `gemini-decision-1` | Model name forwarded to the gateway |
| `geminiDecision.timeoutMs` | number | `2000` | One request timeout; on expiry the answer is dropped and the llm judgement runs |
| `geminiDecision.minConfidence` | number | `0.85` | Confidence needed before a yes/no answer is taken as final; below it the llm judgement runs |
| `allowedPresets` | string[] | `[]` | Mirror of the presets this deployment may pick; empty disables the check. Copy `allowedAgentPresets` from the profile |
| `commandKeywords` | string[] | 17 built-ins | Fallback keywords meaning "this needs commands"; editable |
| `rejectOnMismatch` | boolean | `true` | Master switch for the preset consistency guard |
| `provider` | string | `spawn` | Provider name passed to `startActivation` |
| `maxDepth` | number | `2` | Subagent depth; `1` means a worker cannot dispatch further |
| `maxExec` | number | `8` | Tickets executing at once: counts `status=running` with `phase≠blocked` only |
| `maxQueued` | number | `4` | Tickets waiting for release: counts `phase=queued` only; the two quotas are counted separately, a full one names itself |
| `maxOpen` | number | — | Deprecated: older profiles still load (no error) but it no longer limits anything; execution falls back to the `maxExec` default of 8 |
| `briefMaxColumns` | number | `34` | Display width cap for `brief`; a 汉字 counts as 2 |
| `reportMaxChars` | number | `400` | Character cap for one `dispatch_report` text, counted in Unicode code points (a 汉字 is 1; whitespace, punctuation and newlines are 1 each). A longer report fails before anything is written: the error names the count, how many over, and the fix — long content goes to a file (`/tmp` for one-off evidence, `plans/` or `docs/` in the repo to keep it) and the report carries the path plus a summary. `0` disables the cap; only tool calls are checked, auto reports and old reports are never re-judged |
| `sweepMs` | number | `10000` | Sweep interval in ms, minimum 500; `0` disables the timer |
| `sweepMinutes` | number | — | Obsolete; use `sweepMs`. If set, it wins at `×60000` and logs a warning |
| `waitingMinutes` | number | `12` | How long a ticket may sit in `waiting` before one reminder |
| `blockedMinutes` | number | `60` | Same for `blocked` |
| `runningReminderMinutes` | number | `0` | Reminder interval for `running`; `0` disables |
| `freshMinutes` | number | `2` | Grace period after `disposed` before a worker counts as gone |
| `orphanBlockMinutes` | number | `10` | When the publisher session is gone, retry this many minutes, then block the ticket; `0` disables the fallback (retry forever) |
| `autoReport` | boolean | `true` | When a round ends without a report, record its last output as one |
| `noReportSignal` | boolean | `true` | When a round ends with no report at all, push a "missing report" note |
| `repeatWindowMinutes` | number | `10` | Opening the same request again inside this window counts as a duplicate |
| `handoffPolicy` | boolean | `true` | Append the hand-off rules to the main session prompt; workers are untouched |
| `handoffPolicyText` | string | built-in block | The rules themselves; rewrite the whole block to change the wording |
| `workerPrompt` | string | empty | One block every worker subagent gets in its system prompt; empty or whitespace-only means nothing is appended. Independent of `handoffPolicyText`, which is main-session only |
| `presets` | (string \| object)[] | `[]` | Per-preset prompt text: `"t1"` means this preset exists and adds nothing; `{ name, promptSuffix }` appends text after `workerPrompt`, one blank line apart. A name the registry does not know is ignored |
| `noWaitGuard` | boolean | `true` | Refuse calls that would park the main session; workers unaffected |
| `maxCommandMs` | number | `30000` | Longest a command may hold the main session |
| `maxWaitMs` | number | `5000` | Longest a job wait may hold the main session |
| `routerRestrict` | boolean | `true` | Install the router whitelist on every non-worker session |
| `routerEscapeFile` | string | `~/.dsh/no-restrict` | While this file exists, no whitelist is installed |
| `routerTools` | string[] | see `src/config.ts` | Global tool names the main session keeps; `DEFAULT_ROUTER_TOOLS` is the only source, the count is not repeated here |
| `extraRouterTools` | string[] | `[]` | Extra global names to keep (MCP and friends), named one by one |
| `workerToolDeny` | boolean | `true` | Strip `workerDenyTools` from every worker's tool schema |
| `workerDenyTools` | string[] | 7 names | Memory-write tools a worker cannot see; see `DEFAULT_WORKER_DENY_TOOLS` |
| `workerPromptPrune` | boolean | `true` | Drop every `tool:*` / `mcp:*` section from worker prompts |
| `notifyScript` | string | empty (push disabled) | Push script used by `progress_note`; `DSH_NOTIFY_SCRIPT` supplies the default |
| `notifyTimeoutMs` | number | `5000` | Hard cap on one push |

## Storage and events

A ticket is a stream of JSONL events, append-only. `status` is not a mutable field on a record: it is the payload of whichever append carried it, and `foldEvents` folds the latest value on read. Event kinds: `published`, `spawned`, `spawn-failed`, `ended`, `idled`, `resumed`, `queued`, `delivered`, `reported`, `blocked`, `closed`; bare status lines from old logs are read as `legacy/status`. A half-written trailing line is skipped.

The creation line also carries a queue sequence `seq` (current maximum in the log + 1). Queueing and release order read that number only: two tickets opened in the same millisecond share the same `createdAt`, and falling back to the id made FIFO wobble. Tickets written before `seq` existed have none; they still sort by `createdAt` and then id, so old logs read exactly as before.

`desk` is the only writer, through one `serialize` queue, so no two callers mutate a ticket at once. Above it sit three layers: `store/` (backend, log, fold), `tickets/` (ticket semantics: open, close, reports, delivery, sweeps), and `index.ts` (plugin wiring and tools).

## Statuses and who writes them

Six statuses: `open`, `running`, `waiting`, `blocked`, `done`, `dropped`. The first four are open. The quota is split: `maxExec` counts executing tickets (`running`, not queued), `maxQueued` counts queued ones (`phase=queued`).

- `dispatch_open`: writes `open`, then `running` once the worker is up
- `dispatch_block`: parks the ticket while a person decides (main session only)
- `dispatch_close`: writes `done` or `dropped`; terminal
- The plugin listens for `subagent/end` and turns tickets still in `open` / `running` into `waiting`, recording `stopReason` and the report count in `note` — **it never writes `done`**

A worker only has `dispatch_report`, which appends a line and touches no status. So "why is this ticket still `running`" is a question for the main session and the event stream, not for the worker.

`waiting` means "that session stopped", not "the work was delivered". Delivery is measured by reports: a `waiting` ticket with none gets chased by the sweep.

## Queues

Each ticket carries two queues, both stored as log lines so they survive restarts: messages waiting for the worker (`dispatch_send`) and reports coming back (`dispatch_report`). Each entry has its own id and a `delivered` flag.

`dispatch_send` delivers immediately when the worker is alive and idle; otherwise it queues, and the next idle or sweep delivers it. `dispatch_report` wakes nobody and pushes nothing: `dispatch_list` only shows `«n` (unread reports), and the main session pulls the text with `dispatch_read`, which marks it delivered.

## Sweeps

Every `sweepMs` milliseconds (10 seconds by default) the plugin walks open tickets and emits signals based on status and age:

- `waiting` for `waitingMinutes` (12 by default)
- `blocked` for `blockedMinutes` (60)
- `running` for `runningReminderMinutes` (0, off)

The throttle fingerprint is `ticket:reason:statusSince`, so a given state signals once and can signal again after a round trip. The sweep **only reminds; it never edits tickets**: no status or note is written, and it does not collect reports on the main session's behalf.

There are two delivery paths. Unread reports, a finished round with no report, and tickets that finished or ran too long without closing become sweep facts, attached to `system-prompt/assemble` as a dynamic context (`dispatcher:sweep`, `interpolate: false`): the host renders it as a runtime-context snapshot, so the model reads ticket state rather than a message from the person. Time is rounded to five-minute buckets, so an unchanged state renders byte-identically and the KV prefix stays stable; once `dispatch_list` / `dispatch_read` / `dispatch_close` has seen a ticket, its entries are withdrawn, while unread ones stay. Only `waiting` / `blocked` past their thresholds actually call `followup`, prefixed with `[sweep] ` and stating plainly that the person is not speaking.

The fact table lives in memory only: after a restart the sweep rediscovers what matters, so stale reminders are never read back. Worker sessions never receive this context, and neither do group chats: the test is a reverse lookup over `qqbot/prefs` (sessionId → `qqbot:<appId>:group:<peerId>`), because the host `SessionHeader` carries only `origin` / `agentPreset` and no chat type; deployments without that service (no qqbot) fall back to treating the session as the main one. Wakes (`waiting` / `blocked` followups, conflict queueing and release, out-of-scope notices) go through the same gate and only reach the main session, with a debug line whenever a session is skipped.

## Tool surfaces

With `routerRestrict` on, every non-worker session gets `tools.restrict({ allow: routerTools + extraRouterTools })` as it appears: ticket tools, delegation, memory, and conversation stay; file writes and shells go. Names must match registered global tool names one-to-one. `tools.restrict` throws on unknown names, and `ctx.effect` swallows that into the cordis error handler, so the plugin checks the registry first and warns about names nobody claims instead of letting one typo take down the whitelist.

MCP tools are not in the default list and are not matched by wildcard: to keep one on the main session, name it explicitly in `extraRouterTools`. A wrong name costs a log line, not the whitelist. While `~/.dsh/no-restrict` exists, no session gets a whitelist; `routerRestrict: false` turns the feature off entirely.

`workerToolDeny` strips the seven memory-write tools (`memory_save`, `memory_archive`, `memory_merge`, `memory_reflect`, `memory_split`, `memory_consolidate`, `memory_sleep`) from a worker's schema; `memory_recall` and the retrieval tools stay. A deny list is used instead of an inverse allow list because `tools.schemas()` only projects the global layer — computing `allow` from it would also strip preset-registered agent-layer tools and cripple the worker.

`workerPromptPrune` then drops every `tool:*` / `mcp:*` / `mcp-resource-servers` section from worker prompts: a worker's tool surface depends on its preset, so any statically written list is wrong for some preset and costs tokens. Persona, plan policy, and other non-tool sections are untouched.

## Read-only exit

Pets, commands, and scripts should not parse `tickets.jsonl` themselves:

```bash
dsh-dispatcher tickets --json                  # every ticket
dsh-dispatcher tickets --json --open-only      # open tickets only
dsh-dispatcher tickets --json --id t-abc       # one ticket; exit code 1 if absent
dsh-dispatcher tickets --json --recent 20      # open tickets plus the last 20 closed
dsh-dispatcher tickets --json --backend sqlite --db ~/.dsh/dispatcher/tickets.db
```

With no flags the CLI follows the profile's `store.backend` / `store.file`, exactly like the in-process runtime; the default is still `jsonl`. `--backend <jsonl|sqlite>` picks a backend explicitly, `--db <path>` implies `--backend sqlite` and names the database (relative paths resolve against `DSH_HOME`), and `--state <path>` explicitly uses jsonl. Passing `--backend jsonl` together with `--db` is an error (exit 2); `redis` reports not-implemented and exits 2.

The `--json` shape is fixed and `v` is the schema version. `counts` is computed over the whole log and is not affected by filters. Fields: `id`, `brief`, `goal`, `status`, `owner`, `createdAt` / `updatedAt` / `closedAt` / `statusSince`, `workerAlive`, `pendingInputs` / `pendingReports`, `reportsCount`, `ageMinutes`, `stale`, `epoch` / `epochReports`, `preset` / `presetSource`, `dir` / `note` / `device`. Times are ISO 8601 UTC.

In-process: `ctx.get('dispatcher/tickets')` returns a `TicketReadout`; `payload(selection)` gives the same JSON, `select()` gives `TicketView` objects with `goal`, and `get(id)` returns one ticket.

For cross-process readers, every commit atomically rewrites `$DSH_HOME/dispatcher/tickets.snapshot.json` with all open tickets plus the last `snapshotRecentClosed` closed ones, in the same shape as `--json`. A temp file plus `rename` means a reader always sees a complete document.
