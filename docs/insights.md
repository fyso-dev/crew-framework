# Usage insights

Use the [Steward audit](audit.md#measurements-and-limits) for project health and measurements per accepted product in **Estado**. Read the latest attempt before using the historical report. In a [split project](audit.md#choosing-the-project-and-source) a queue must match the selected source directory. The flow-based delivery counts below measure operational throughput. A completed flow alone cannot establish product acceptance.

`crew insights` turns flow timelines and native session transcripts into computed facts: yield, waiting, block causes, tokens and cost, and a ranked list of recommendations with evidence. No model reads the logs. The `token-saver` and `mejora-continua` roles start from these facts instead of re-reading history, and every claim points to a file and a timeline index or a session.

```
crew insights [--since ISO] [--until ISO] [--ticket ETP-n] [--json] [--out DIR] [--home DIR] [--no-write]
```

- Without options it computes over everything, writes `<state>/.crew/optimization/insights.json` and `insights.md`, and prints the Markdown report.
- `--since` / `--until` select attempts whose first event falls in `[since, until)`. A run with a window or `--ticket` prints only, unless `--out DIR` is given, so a partial view never replaces the canonical report.
- `--ticket ETP-n` prints one ticket's fact sheet: its attempts (stage, outcome, provider, model, effort, tokens, cost, wait, block cause), returns, totals and the recommendations that mention it. Roles should call `crew insights --ticket ETP-n --json` and quote the sheet rather than opening transcripts.
- `--json` prints JSON instead of Markdown. `--home DIR` reads transcripts from another home directory (`~/.claude/projects`, `~/.codex/sessions`). `--no-write` never writes.

The command is read-only apart from those two files. It logs nothing to the session log and makes no network or model calls.

## Cost view

The dashboard's **Costos** view shows the same costs by ticket, stage, model and attempt ([how it works](../crew-ui/INDEX.md#costs-view)). The cost is what Claude Code reports in the transcript, not a subscription invoice. The view also reads the sessions of the project's operator and shows them apart from the flows; `crew insights` does not include them. Neither counts the project chat, standalone sessions or agent summaries, and Codex attempts have no cost. A period there selects attempts by when they ended, in calendar days of the browser, and a stage filter does the same by stage; `--since` compares the time an attempt was queued. With no filter the flow totals are those of `crew insights`.

## Inputs

| Input | Where |
|---|---|
| Flow timelines | `.crew/flows/*.json`, the replaced runs in `.crew/flows/completed/` and every file in `.crew/flows-archive/` |
| Claude transcripts | `~/.claude/projects/*/<sessionId>.jsonl` and its `subagents/` |
| Codex rollouts | `~/.codex/sessions/YYYY/MM/DD/rollout-*-<sessionId>.jsonl` |
| Rules | `crew-ui/insights-rules.json` |

An attempt is one `attemptId` in a timeline. The same attempt in a live flow and in archived copies is counted once, and the first copy in sorted file order is the evidence pointer (the live flow sorts before the archive). Files that are not valid flows are counted in `counts.unreadableFlowFiles` and skipped.

## Per-attempt facts

`ticket`, `stage`, `agent`, `attemptId`, `sessionId`, `queuedAt`, `runningAt`, `endedAt`, `outcome`, `tryIndex` (0 for the first attempt of that stage on the ticket) and `returnIndex` (returns the ticket had had when the attempt was queued).

`outcome` is settled by the **last** terminal event of the attempt (`succeeded`, `blocked`, `rejected`, `failed`, `completed`), so a later block overrides an earlier success. A `ci-result` event also settles the attempt: reason `passed` is `succeeded`, `failed` is `failed`, anything else (such as `timeout`) is `blocked`. Without any of these the outcome is the first that applies: `waiting-ci`; `answered`, when the person answered the question the attempt handed over; `waiting-human`, when it handed over and has no answer yet; or `open`. `succeeded` and `completed` pass. `runMin` is measured from `runningAt` to the settling event, except in an attempt that handed a design to the person, where it ends at that hand-over (`waiting-human`).

The time a person takes to answer a design is not owner wait, which counts only `blocked` and `rejected` attempts. An `answered` or `waiting-human` attempt is not terminal, so a ticket whose first design attempt asked a question is left out of that stage's first-pass yield: a question is neither a pass nor a failure.

`reason` is kept only when it is a known framework string (the `knownReasons` list in the rules file); any other text may carry paths or messages and is replaced by `sha256:` and 16 hex digits. Attempts whose start or end timestamp cannot be parsed are left out of every metric and counted in `coverage.invalidTimestamps`.

From the transcript: `provider`, `model` / `models`, `effort` / `efforts`, `tokens` (`input`, `cacheRead`, `cacheWrite`, `output`, `reasoning`, `total`), `costUsd`, `toolCalls`, `largestToolOutputBytes`, `peakInput`, `compactions`.

- Claude: one entry per `message.id` (the largest value per field, as Token Saver counts it); `input` excludes cache; `reasoning` is the thinking subset of `output`. Cost comes from the `cost-state` line and is dropped when the transcript marks a model cost as unknown. Subagent transcripts are included.
- Codex: the cumulative `token_count` snapshot is differenced; `input` excludes cached and written tokens; `reasoning` is a subset of `output`. Codex reports no cost.
- **Resumed sessions.** When several attempts share a `sessionId`, each message goes to the attempt with the latest start (`queuedAt`, else `runningAt`) not after the message, because a resumed agent makes requests before Crew polls it as running; messages before the first start go to the first attempt. Codex deltas are taken between snapshots on the same boundaries. A session cost cannot be divided, so shared attempts have `costUsd: null` and `costShared: true`, and the ticket cost counts each session total once. That total is the whole session's: when a session only partly overlaps the window, its whole cost is still charged to the attempts inside it.
- Cost is never estimated. A missing transcript leaves every transcript field absent and lowers the coverage figures.

`build` is the Crew version and commit that launched the attempt (`<version>+<sha>`, with `-dirty` or `-unverified` when so). It comes from the `crew run` record in `.crew/sessions/run-cwd.jsonl` for that ticket and Claude session, made between the moment the attempt was queued and the next attempt of the session. It is the Crew that ran the agent, which can differ from the dashboard's. Without a matching record the field is absent, as for Codex, local stages and launches made before Crew recorded it.

## Review rounds

A round starts with the first attempt of a stage queued after that stage rejected the same ticket, and takes the later attempts of the stage (a CI wait, a retry) until one succeeds, completes or rejects. A first review is not a round. The window selects rounds by their first attempt. `reviewRounds` groups them by stage, `build` of the first attempt (`unknown` when absent) and `continued`, true when the round resumed the rejected session:

- `rounds` and `tickets`.
- `measured`: rounds that gave a result and have tokens for every attempt. The others are counted, not averaged.
- `cacheWrite.mean`, `cacheWrite.median` and `cacheReadMean`, over the measured rounds.

To compare two builds, run `crew insights` and read the rows of each build with the same stage and `continued`. Read `measured` first, and compare similar tickets: ticket size changes the numbers as much as the build does.

## Metrics

All rates are rounded to 4 decimals, minutes to 2, cost to 6; percentiles are nearest-rank.

| Metric | Formula |
|---|---|
| First-pass yield (`stages.<s>.firstPass.fpy`) | per ticket, the attempt with `tryIndex` 0 (the one that opened the stage, numbered over all attempts, not only the window), if it has a terminal outcome; passed / tickets. With a window, a ticket whose first attempt is outside it is not counted, so a retry never passes as a first pass |
| Owner wait (`ownerWait`) | a `blocked` attempt: time from its end to the next attempt queued for the same ticket and stage. A `rejected` attempt: to the next attempt queued for the ticket in any stage (the automatic return). Mean, median, max, total |
| Owner wait share | total wait / (total wait + run time + queue time) of the stage's attempts |
| Reattempts / operator retries | attempts minus tickets; count of `retry` events |
| Tokens per stage and per delivered ticket | sums of `tokens`; a delivered ticket has a flow with status `completed` |
| Local attempts (`stages.<s>.localAttempts`) | attempts of the stage with provider `local`, which ran [without a model](flows.md#running-a-stage-without-a-model). The agent's attempt at a case the command [could not decide](flows.md#using-a-model-only-when-the-command-cannot-decide) is not local, and the command's attempt before it (outcome `undecided`) does not use up a try in first-pass yield |
| Tokens per ticket (`stages.<s>.tokensPerTicket`: `n`, `mean`, `median`) | `tokens.total` of the stage's attempts summed per ticket; the median is nearest-rank, as the percentiles. A ticket with only local attempts counts as 0. A ticket with model attempts of which none has usage is left out of `n`, never counted as 0; one with usage for only some of them counts what is known |
| Cost per delivered ticket | sum of each session's reported total, over tickets with a report |
| Cache-write share | `cacheWrite / (input + cacheRead + cacheWrite)` |
| Peak input | per attempt, the largest single request input (Claude: input + cache read + cache write; Codex: `last_token_usage.input_tokens`); p50, p90, max and count over the cap, per stage, also in `insights.md`. This cap belongs to the rules file; a project's [token limits](flows.md#token-limits) are separate |
| Telemetry coverage | attempts with a transcript, a model, an effort, and a breakdown by provider |

## Base drift

Present only when some attempt carries a [base measurement](flows.md#keeping-the-base-in-sync). `baseDrift` compares each finished attempt of a stage after the writing one with the previous finished attempt of that stage on the same ticket:

- `reruns`: how many such pairs there are.
- `baseOnly`: the merge base changed and the patch ID did not. The re-run came only from the base.
- `mixed`: both changed. Resolving a conflict changes the patch ID, so some re-runs caused by the base count here.
- `withoutData`: one of the two was not measured or could not be read, or they do not cover the same repositories.
- `refreshes`: times the writing stage was sent back before review. A refreshed attempt is not a try of the stage in first-pass yield.

## Block causes

`blockCauses.flows` classifies every blocked flow by `handoff || reason`; `blockCauses.attempts` classifies each blocked attempt (by its reason, plus the flow handoff for the attempt that ended the blocked flow). The classifier lowercases the text and returns the first rule in `causes` whose regex matches; otherwise `unclassified`. Order matters: put specific rules before generic ones.

`blockCauses.unclassified` lists the residue as `{ticket, flow, sha256}`, the digest of the lowercased text, never the text. To improve coverage, read those handoffs, add a rule and bump `version` (patch for a new rule, minor for a changed order or meaning). Measure coverage again on new data: rules written from a sample overfit it.

## Detectors and recommendations

Thresholds live in `insights-rules.json` under `detectors`. Each recommendation has `id` (`detector/stage/cause`), `value`, `threshold`, `n`, `score`, `rank`, `evidence` (up to 5 `{attemptId, file, index, sessionId, ticket}`) and, for those that feed the lifecycle, a `success` criterion.

| Detector | Fires when | Success criterion for a trial |
|---|---|---|
| `fpy-low` | stage FPY below `threshold` over at least `minN` tickets | `fpy` at least `target` |
| `owner-wait-share` | owner wait share above `threshold` over at least `minN` waits | `ownerWaitShare` at most `target` |
| `block-cause-dominant` | a cause is above `threshold` of blocked attempts, at least `minN` | `causeRate` (blocked with that cause / attempts in the stage) at most `targetRatio` times its baseline |
| `cache-write-high` | cache-write share above `threshold` | `cacheWriteShare` at most `target` |
| `peak-input-over-cap` | share of attempts with peak input above `capTokens` is above `threshold` | `overCapShare` at most `target` |
| `ticket-token-outlier` | a ticket's tokens exceed `ratio` times the median | none (advice only) |
| `telemetry-gap` | transcript, model or effort coverage below `threshold` | none (advice only) |

`score = weight x min(1, |value - threshold| / threshold) x log2(n + 1)`, rounded to 3 decimals; ties break by `id`.

## Feeding the improvement lifecycle

The background loop (`token-background.mjs scan`) recomputes insights when the flows, the referenced transcripts or the rules changed, and at most every ten minutes (`insights-state.json` keeps the fingerprint). The dashboard server does the same, hourly, in a project with a [median ticket budget](flows.md#token-limits), without touching `improvements.json`. In the loop, `improvements.json` then gains plans of kind `insight-<detector>` keyed `detector/stage/cause`:

1. A recommendation with a `success` criterion (never one about the `unclassified` cause, which asks for labeling) opens a `trial` with a baseline and a target fixed at that moment (at most three new plans per scan and one per detector; none while a plan for the key is open or was closed within `trial.cooldownDays`).
2. Each trial stores the `rulesVersion` it was opened under. If the rules version changes, it is closed as `expired` with `closeReason: rules-version-changed` instead of being judged, because its baseline and target were defined by other rules.
3. The trial is judged on attempts queued after it opened, in its stage. For `fpy` only tickets that entered the stage after the trial count.
4. At `minN` samples (never fewer than 3) the metric is compared with the target: `review` if it meets it (a person confirms quality before adopting), `withdrawn` otherwise. After `trial.windowDays` without enough samples it is `expired`.

The existing rules and statuses are unchanged.

## Determinism

- The window is a parameter; nothing in the computation reads the clock. Output has sorted keys, stable ordering (start time, then id), rounded numbers, `rulesVersion`, `window` and `inputHash`.
- `inputHash` is the SHA-256 of the sorted entries `flow:<path>:<sha256>` and `transcript:<provider>:<sessionId>:<sha256>`, plus `build:<attemptId>:<build>` for each attempt with a build. Absolute paths and modification times are not part of the output, so a copy of the same inputs gives byte-identical files.
- The result depends on inputs only. Transcripts above `limits.maxTranscriptBytes` are skipped and counted in `coverage.skippedLargeSessions`.
- Tests: a golden file for a synthetic project (`tests/fixtures/insights-expected.json`; regenerate with `UPDATE_GOLDEN=1 node --test crew-ui/insights.test.mjs`), a determinism check, a classifier table, a resumed-session split, detector thresholds and a CLI smoke test.
- Token Saver's per-ticket audit now adds provider, model, effort, `costUsd` and `attemptId` to each session, read with the same transcript code.
