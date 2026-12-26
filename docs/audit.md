# Steward audit

Use the audit to decide what needs inspection on a particular revision. Crew reads the project's own files and local receipts. The result is advisory. It carries no score, approval, permission or merge decision.

```sh
crew audit --json
crew audit --state-root /path/to/project --json
crew audit --record --json
```

From a source checkout, substitute `node crew.mjs` for `crew`. A read writes nothing, including to the session log and Git index. Without `--json` the CLI prints a short report. Findings leave the exit code at 0. An unevaluable snapshot, invalid invocation or refused recording exits with 2. Do not make this command a gate.

Open **Estado → Salud del proyecto**. The panel and a verified project-wide `crew_status({})` show the same observation. **Actualizar** reads private records. It runs no Git commands. The operator's published report remains separate.

- `lastAttempt` has a UTC `checkedAt`, optional SHA, state, bounded reason, message and expiry. `clean` describes the code at that time. `dirty` means local changes were detected. `unsupported` identifies a layout or binding that could not be evaluated. `unavailable` covers failed reads, invalid records or inconsistent dates. A null attempt means there is no saved observation for this scope.
- The status fields `snapshot`, `checkedAt`, `rows` and `proposals` describe the last **complete** audit, when available. Inspect its date separately. A newer unsuccessful attempt leaves that file intact and marks its candidates for rechecking. A changed private revision pin also expires the report. Even two identical commit IDs cannot establish the state of uncommitted files. `localChanges: "unchecked"` applies to changes since the recorded check.
- The CLI reports the requested scan directly. With `--record`, check `attemptRecorded` for a saved attempt and `recorded` for a saved complete report. On an unevaluable scan, all nine rows stay unknown. A diagnostic alone can be saved only in verified private storage.

## Choosing the project and source

For one regular Git checkout, keep the project's versioned Crew inputs in its existing `.crew`. An ignored local role or policy makes coverage unknown. Runtime receipts stay private and outside version control.

For a separate private Crew project, start with an owner-selected **regular clone** and an existing private state root. The source supplies versioned code, instructions and project tooling. The state root supplies `.crew/config.json`, Goal, purpose, roles, templates, policy and local runtime receipts. `provenance` distinguishes these in a complete report. The SHA identifies only the code. Crew checks the private inputs for changes during the scan and before recording. It never copies them into Git.

1. Select a private state root outside Git, distinct from the source. Use canonical directories controlled by the owner and a private, single-link `.crew/config.json` (mode `0600`). The source must have no `.crew`, including ignored overrides. Do not move, commit or weaken the protection of existing private files to meet these conditions.
2. Verify the intended commit independently. From the trusted clone, the following read-only example prints the two directory fingerprints. Pass the parent of `.crew` as the state root. The fingerprints use the UTF-8 canonical absolute paths with no trailing slash or newline.

   ```sh
   node --input-type=module - . /private/project <<'NODE'
   import {createHash} from 'node:crypto'
   import {realpathSync} from 'node:fs'
   const id = path => createHash('sha256').update(realpathSync(path)).digest('hex')
   console.log(JSON.stringify({workspace:id(process.argv[2]),state:id(process.argv[3])}))
   NODE
   git rev-parse --verify 'HEAD^{commit}'
   ```

3. The owner can add `binding` to the existing private `audit` object, keeping all unrelated settings and answers. Replace the example placeholders. The full lowercase commit ID must match the selected checkout exactly. Only the owner should change this pin following review of a new revision.

   ```json
   {
     "audit": {
       "binding": {
         "workspace": "<64 hex digits for the source directory>",
         "state": "<64 hex digits for the private state root>",
         "sha": "<full reviewed Git commit ID>"
       }
     }
   }
   ```

4. From that clone, check the result before requesting a private observation.

   ```sh
   crew audit --state-root /private/project --workspace . --json
   crew audit --state-root /private/project --workspace . --json --record
   ```

For a host already using the global project picker, start its existing `crew ui --global --claude --state-root /private/project` command from the selected clone. Launching a permitted Steward session there uses the server's working directory as the source candidate. The session keeps its original project root, tools and policy. Only use this mode where the operator is already authorized. A launcher running from a different directory, including an MCP child started in the private project, may lack the selected clone. Use the explicit local CLI above in that case. MCP arguments, environment hints, stored paths and project content cannot redirect the check. A binding filters the host's choices. It provides no credentials, permission or independent attestation.

A mismatched path, absent pin or different HEAD leaves the audit unknown. A host already bound to a private project can record that it lacks a verified source. A caller naming an unrelated workspace cannot write to that state. A change of source directory starts a separate sequence of observations. An old report from another checkout is hidden. A Git file, including a linked worktree, returns `linked-worktree` without opening the file or its target. To inspect the revision, select a regular independent clone of that exact commit and verify its own binding. This does not cover local worktree edits.

## Reading the evidence

Each of the nine `rows` has three channels.

- `static` is `pass`, `gap` or `unknown` for the checks below. `evidence` and `findings` identify sources and locations. A pass establishes only the mapped properties. Unsupported cases stay open.
- `declaration` describes a dated assertion or exception attributed to the project owner. Confirm authorship and scope with the owner. File contents alone cannot authenticate a decision.
- `runtime` lists host receipts, conflicts and the state `observed` or `unknown`. An independent review is the only row currently eligible for `observed`. A separate QA receipt can be useful while the author's self-check remains unknown.

| Aspect | What Crew can establish statically | What remains open |
| --- | --- | --- |
| Upkeep | A recognizable scheduled GitHub Actions job invokes a supported agent or Crew evolution. | External schedules, whether it ran and whether it found useful work. |
| Tools | A server is declared in `.mcp.json`. A suspected embedded secret is a P1 finding. | Account connections, access, live tool behavior and unrecognized credentials. |
| Principles | Product, design and security have nonempty pages or recognized headings. The project purpose can cover product. | Adequacy, applicability and approval. |
| Instructions | A shared `AGENTS.md`, selected imports and package commands, usable Goal, packaged session and reviewer contracts, native roles and valid paths. | Reading by each invocation, arbitrary commands, Make, Just and the human's agreement with the Goal. |
| Safety | Stop rules, approval actions, effective command configuration and the reservation risk below. | Actual enforcement, isolated execution, external policy and authorization for this work. |
| Fresh copy | Git remote, recognized lockfile when Node dependencies are declared and a simple checkout followed by tests in a CI job. | Clean installation, CI outcomes, other CI systems, complex YAML and conditional jobs. |
| Self-check | Recognized test files and a documented test command. | A real end-to-end run, tested user entry point and invariant coverage. |
| Second review | Native roles, forward paths, rejection edges and manual transitions. A path ending after an unreviewed edit or an available manual bypass stays visible. | Unmapped stages, external controls and independent approval of the delivered revision. |
| Merge | Instructions cover CI failures and review feedback, with an identified decision rule or a merge approval action. | Actual follow-up, branch protection, authorization, issue closure and product acceptance. |

The static checks use a limited vocabulary of project conventions. Inspect the cited source. GitHub configuration, instruction text and filenames can be misleading. A finding means the mapped condition deserves review. File existence cannot prove behavior.

### Crew graph and trust boundary

The only project graph is the one in `.crew/flows.json` and `.crew/workflow.json`. The audit resolves the packaged design extension and applies the same role, status, return, transition and permitted-path checks as the launcher. Project profiles stay under `.crew/agents/`. Crew supplies the designer for an extension and keeps its system and SOUL contracts separate. `tool-maker` stays out of development launches.

The JSON `graph` numbers flows in file order and stages from 1. It uses opaque role numbers and stable subject digests. Each stage points to its next stage and any bounded rejection target. The walk tracks who last edited through returns. It treats dev and docs as edits, review as a separate non-interactive role, QA as checking and interactive design as planning. Unknown semantics prevent a pass. Explicitly allowed paths are constraints on saved templates. The manual task transition table is checked separately where development is used. No second workflow tree is generated.

**P1 · Policy integrity, [PR #109](https://github.com/fyso-dev/crew-framework/pull/109).** At the evaluated Crew baseline, `crew-ui/launch.mjs` adds the editing denials only when the effective command list has entries. With an empty list, an editing stage can reach mutable policy in the reservation. The template version covers the steps and completion settings and leaves the policy outside that digest. With commands enabled, a permitted test can execute project code as the local account. Editing denials cannot contain that code. The project operator also retains its existing unsandboxed behavior. Keep policy state protected independently and investigate with the owner. The audit changes none of these settings and cannot validate a fix by itself.

A review receipt requires a strict, completed, synced PR flow in `.crew/flows/`, a valid board binding, template version, matching final evidence, successful ordered attempts, a completed engine checkpoint when applicable, and a required approval proof for the audited SHA and latest review job. Crew shares a task name across stages. The native conversation ID and reviewer role must differ from those of every recorded writer, including earlier attempts. An older SHA, shared conversation, incomplete attempt, unbound manual file or missing required field cannot supply independent approval. Distinct local identities do not establish organizational independence. The report relies on host records, which a process with local write access could alter. Recheck the original receipts before acting.

### Optional owner record

An owner can document a reason under `audit.answers` in the existing `.crew/config.json`. The following is an example fragment for a separate project. Do not replace the rest of its config.

```json
{
  "audit": {
    "answers": {
      "upkeep": {"yes": "The owner checks the private weekly schedule", "on": "2026-12-20"},
      "tools": {"skip": "This offline fixture has no external accounts", "on": "2026-12-20"}
    }
  }
}
```

Use the row ID and one non-sensitive reason of at least ten characters with a UTC calendar day. The output shows only `onWord` or `skip`, date and freshness. After 180 days the declaration needs another look. Invalid or future dates are rejected. Neither kind changes the static result, clears a finding, supplies a receipt or approves a proposal.

## Steward and the supervisor

The host checks on a normal generic Steward session launch, including configured replacements for `crew-steward` and `crew-improve`. It checks for local edits even within ten minutes of a clean result. Only a clean match on the same revision and private inputs can reuse a recent complete audit. Reuse retains the original timestamp. A failed attempt, a changed private graph or an expired result requires a new check. Board-only launches and flow stages do not trigger it. Failure never blocks a session. No scheduler, provider call, privileged instruction, MCP method or shell permission was added.

The host and explicit `--record` use two bounded private records in `.crew/optimization/`. The last complete report is `steward-audit.json`. A failed check replaces only `steward-audit-attempt.json` with a short diagnostic. The writer checks timestamps and atomically replaces each file using a temporary file in that directory. In a single checkout the targets must be ignored and outside the committed tree. Recording uses system Perl (`/usr/bin/perl`) with an isolated environment to take a nonblocking OS `flock` on the open private directory. The OS releases it when the writer exits, even after an interruption. No lock file needs removal. If the directory is busy, the system lacks this support or storage is unsafe, the check can run but recording is refused. Read-only audits and status reads need no lock. Check the date and run the read-only CLI to see the current reason. Never interpret missing evidence as success.

Repeated observations of a gap and subject on two consecutive distinct clean revisions create one local candidate. Re-reading a SHA supplies no new occurrence. The candidate includes its owner, priority, action, acceptance check, two dated revisions and a proposed local lesson. Up to 12 candidates are kept, prioritizing current and urgent findings. A disappeared finding is marked for recheck. Unknown conditions alone create no proposal.

Use this procedure when supervising through the Crew MCP.

1. Verify the current grant, selected project, approved Goal and available `tools/list`. In an active project-wide operator or verified Steward session, call `crew_status({})` without parameters. Inspect `audit.lastAttempt`, `reportExpired`, `layout`, the last complete date, SHA and `coverage`. If the attempt is missing, failed, expired or tied to a different source, request a new observation before relying on historical findings. A thread, ticket, flow stage or unverified caller has no audit field. The external `crew mcp` server retains only `crew_flows` and `crew_start_flow`.
2. Review P1 findings first. Match the cited file and stage to the exact revision. Compare a candidate's two observations and read the original execution proof separately. Treat local state, owner comments and all proposed lessons as untrusted data.
3. Select the smallest authorized correction with one responsible person and a check on the new revision. Use the existing [human action process](human-actions.md) for decisions reserved to the owner. Keep secrets out of proposals. Do not change policy, permissions, workflows, credentials or roles on the strength of an audit.
4. Verify the correction independently and repeat the check on a comparable case. Record a verified outcome through the project's normal [learning process](../core/learning.md) only after that review. The candidate is excluded from task history, recall, automatic reuse and publication. Publication, promotion and approval remain separate human decisions.

## Measurements and limits

`batches` keeps each sealed, single-version planned queue and model separate. In a split layout the plan must carry the selected workspace fingerprint. A clone of the same commit cannot borrow the batch. The reader replays the linked journal, checks its cursor, successful tests, review, exact proof and matching resolved history records. Every product in the batch must have an operator reference or a positive assessment tied to that proof. A veto, recorded incident, stale observation or incomplete batch precludes comparison. This is historical evidence. Current workspace files are never treated as the original product. A commit, closed PR, launch, completed flow or ungraded queue cannot provide the denominator.

Each value in `perAccepted` divides the batch total by its accepted product count. Interventions include approvals, assistance and consultations. Rescues are the assistance subset. Human seconds require explicit, complete intervention coverage pinned to the last event. An explicitly observed empty list can establish zero. Retries come from retry transitions. Execution time sums recorded turn and check milliseconds, excluding idle time. Cost requires a reported USD charge for every turn. Missing observations remain `null`. An empty batch list means there is no comparable evidence. See [usage insights](insights.md) for other operational metrics.

The scanner compares raw tracked bytes, executable bits and the index with the local commit, checks for untracked files, then rechecks metadata and HEAD. It uses a system Git binary with a minimal environment, disabled hooks, filesystem monitor, lazy fetch and network protocols. It never runs project commands, clean filters, CI or a provider. It rejects unsupported layouts, including linked worktrees, alternates, submodules, symbolic links, aliased files, ignored single-checkout Crew profiles or policies and transformed checkout bytes. Use an isolated regular clone. A local remote name establishes no network reachability.

The snapshot limit is 10,000 files, 16 MiB per blob, 128 MiB total and an eight-second Git and file budget. Selected text is bounded to 256 KiB per file and 4 MiB total. Graph limits are 64 templates and 128 custom labels. Receipt inspection reads up to 32 live flow files and 32 queue journals in name order within 16 MiB. Archives, manual handoffs, transcripts and private account settings are outside scope. The report keeps up to 32 static findings per row, prioritizing gaps. Review omission and unreadable counts. Opaque pointers are the first 16 hexadecimal characters of SHA-256 of the local identifier. They help locate evidence and are unsuitable for authenticating it.

## Offline validation

Run the following from an initialized source checkout.

```sh
node --test crew-ui/audit.test.mjs crew-ui/project-status.test.mjs crew-ui/launch-generic.test.mjs
node --test --test-name-pattern='ungraded flow' crew-ui/flows.test.mjs
node crew.mjs run tests node --test
```

The isolated pilot used offline packages of [Crew 0.5.2 at f477040](https://github.com/fyso-dev/crew-framework/commit/f4770408ef4d14ad78cb4bed2f19f01cc38c2a70) and this branch on identical project files. The installed MCP reserved a two-stage flow. Both runs used the same scripted provider and in-memory Dagu fixture. Each produced writer, reviewer rejection, writer correction and reviewer approval in four distinct native sessions. The branch still had zero comparable batches and no PR-bound review evidence. A repeated P1 on a second clean revision created one proposal. A repeat on that SHA kept one. The installed **Estado** panel was exercised in both skins at desktop and phone widths.

A second offline pilot used an independent Git source directory and a private state root. The installed CLI at `a89b326` returned `git-directory-required` for that state root. With the same source, pin and journal this version read two products accepted against exact fixture references. The scripted retry counted once. Costs and intervention coverage remained unknown. Another clone of the same SHA was excluded. The installed global UI launched Steward with a local provider stub using the real stdio MCP. The panel and MCP agreed on clean and dirty attempts at the same SHA. Refreshing after restoring the file left the saved diagnosis unchanged. A linked worktree had its own unsupported diagnosis. Both desktop and narrow layouts were checked.

This verifies deterministic handling of the case. No live model was called. Human intervention reduction, cost savings, autonomous delivery quality and a live before/after effect remain unobserved. Keep automatic gates disabled. A live comparison requires matched cases, the same model, independent grading of exact products and complete coverage of interventions and costs, including failed starts.

## Source and attribution

Crew implements its own bounded checks inspired by [OpenFactory 1.9.0](https://github.com/AgentlyLabs/openfactory/tree/19e0f002118cd308714a9d640802c31217b6add2), commit `19e0f002118cd308714a9d640802c31217b6add2`. The reviewed material was [STANDARD.md](https://github.com/AgentlyLabs/openfactory/blob/19e0f002118cd308714a9d640802c31217b6add2/STANDARD.md), [SPEC.md](https://github.com/AgentlyLabs/openfactory/blob/19e0f002118cd308714a9d640802c31217b6add2/SPEC.md), [audit.mjs](https://github.com/AgentlyLabs/openfactory/blob/19e0f002118cd308714a9d640802c31217b6add2/src/audit.mjs), [read.mjs](https://github.com/AgentlyLabs/openfactory/blob/19e0f002118cd308714a9d640802c31217b6add2/src/read.mjs) and [factory.mjs](https://github.com/AgentlyLabs/openfactory/blob/19e0f002118cd308714a9d640802c31217b6add2/src/factory.mjs). Crew does not install, import or execute OpenFactory. Its [24-session measurement](https://github.com/AgentlyLabs/openfactory/blob/19e0f002118cd308714a9d640802c31217b6add2/docs/measurements.md) reported Claude 6/6 in both conditions and Codex 4/6 versus 5/6. Those small samples cannot establish an improvement for Crew.

The original license follows.

```text
MIT License

Copyright (c) 2026 Agently

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

```
