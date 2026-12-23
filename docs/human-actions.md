# Human actions

An agent can propose a command, a new Crew session, a Crew flow or a manual task. The project owner reviews and runs one proposal at a time. A proposal grants no authority. It creates no scheduler entry and never satisfies a proof requirement.

## Proposal

`human_action_propose` accepts the following object. The example uses a disposable project. Choose a future expiry for a real request.

```json
{
  "task": "demo",
  "title": "Check the local console",
  "why": "Confirm that the owner can inspect and run the proposed command.",
  "kind": "command",
  "payload": {"argv": ["echo", "ok"], "cwd": "."},
  "preconditions": [],
  "expectedProof": "Exit code 0 and output ok",
  "expiresAt": "2030-01-01T00:00:00Z"
}
```

Crew assigns the ID, time, proposing session and role, and initial status. The proposer cannot choose an approver or a result. Use the configured task or session name. Keep credentials out of arguments, prompts and expected proof. The owner must be able to review these fields in full.

Ordinary sessions, flow steps, scoped supervisors and scheduled board reviews file requests under their own task or session. The project operator and stewards can file requests for other tasks in the current project. When the target session or flow task has a different name, review both the filing task and the destination before you confirm.

| Kind | Payload |
| --- | --- |
| `command` | An argument array `argv` and a project directory `cwd`. Crew starts the program directly. |
| `crew-session` | The same `session`, `agent`, `model` and `prompt` as `crew_start_project_session`. |
| `crew-flow` | The same `flow`, `task`, `prompt`, optional `model` and applicable `board` as `crew_start_flow`. |
| `manual` | `instructions` describing what the owner must do before recording completion. |

### Conditions

Use a `git-head` precondition with a project-relative `cwd` and a full `sha` to pin a local commit. A `command` precondition carries its own `argv` and `cwd`. It must exit successfully and can require an exact trimmed `expectedStdout`, for instance the remote head SHA. The following example pins both heads. Replace the sample commit and pull request with the actual reviewed values.

```json
[
  {"kind": "git-head", "cwd": ".", "sha": "0123456789abcdef0123456789abcdef01234567"},
  {
    "kind": "command",
    "cwd": ".",
    "argv": ["gh", "pr", "view", "42", "--json", "headRefOid", "--jq", ".headRefOid"],
    "expectedStdout": "0123456789abcdef0123456789abcdef01234567"
  }
]
```

Inspect these command arguments as carefully as the action. Commands in the conditions run only after owner confirmation. Add any required green-check command as a separate condition. The first failure stops the run. For a remote write, also use the destination's compare-and-set option to protect changes between checking and publication.

## Owner workflow

To work from a terminal, use `crew actions list` and `crew actions show <id>` to inspect the project queue. Run `crew actions run <id>` or `crew actions reject <id>` from your own terminal. Review the complete action before typing the displayed confirmation. For a manual task, finish the instructions and record what you observed. The terminal confirmation requires the owner's interactive session.

Use `crew actions list --task demo --status proposed` to filter by task and status. Use `crew actions show <id> --json` for the audit trail. Set `CREW_HUMAN_ACTION_TERMINAL=0` on the dashboard server to disable opening a local terminal from the page. Command copying remains available.

The dashboard supports Terminal on macOS and a local graphical terminal on supported Linux systems. In **Acciones**, expand **Copiar comando** on a pending proposal to copy the command for execution, recording a manual task as done, or rejection. If the browser blocks clipboard access, the command stays visible and can be selected manually. Paste a command with absolute paths into a terminal on the dashboard server, for example over SSH. If the command starts with `crew actions`, use a terminal in the project's directory with Crew available on `PATH`. Copying leaves the proposal pending. The CLI presents the action for confirmation before accepting a decision.

For a Crew session, the server records the launch adapter and working directory with the proposal. It includes them in the reviewed fingerprint. The agent cannot supply these fields. A different adapter or directory at launch stops the request. Inspect the proposed session name, role and directory before confirming.

If your project uses custom launch adapters, configure `CREW_LAUNCH_ADAPTERS` in the terminal where you make the decision. Restricted sessions cannot load custom adapters. They can propose a session using their own verified launch record. Ask the operator to propose a different session name if Crew cannot verify its destination.

Crew stores one private directory per action under `.crew/human-actions/`. Decisions apply to the reviewed item only. An expired, rejected, already running or terminal action cannot be run again. A changed precondition requires a fresh proposal. A success records the outcome of the command or launch. Check the named proof and the actual session or flow result separately before closing the task.

| Status | Meaning |
| --- | --- |
| `proposed` | An agent sent a request. The owner can inspect it, run it or reject it. |
| `approved` | The owner confirmed this request and Crew is checking the conditions. |
| `running` | The command, launch or manual confirmation is in progress. |
| `done` | Read the result and verify the named proof. A session or flow may still have work to do. |
| `failed`, `expired`, `rejected` | Inspect the reason. Review any partial effects before requesting a new action. |

For the example above, the owner should see `echo` with exactly one argument, `ok`, and the expected project directory. After confirmation, check that `show` reports `done`, exit code 0, the output `ok`, a timestamp and the local account. The next operator status should show the outcome and remove the request from the pending list.

## Dashboard decisions and agent help

The owner opens **Acciones** in the selected project and reviews one proposal. The panel shows who filed it, the associated task and conversation when Crew can verify them, the expiry, the intended effects, and the evidence to check. It shows the exact command and directory or the session or flow destination, role, model, and launch adapter where applicable. The owner reviews each precondition alongside the action.

- **Confirm a command, session, or flow.** Open its review and click the confirmation button. Crew binds the decision to the reviewed fingerprint and runs preconditions in order. Commands and preconditions run with closed input. Use the terminal workflow for programs that require interactive input. Sessions and flows use their normal launch and admission rules. The result offers to open the resulting project session or flow.
- **Record a manual task as done.** Carry out the instructions and add an observation under **Añadir nota** if useful. Click **Registrar como hecha**. With no preconditions, that click records completion. With preconditions, it opens their review and **Confirmar registro** runs them before Crew records completion. Reading the proposal, asking for help, or receiving an agent reply leaves the proposal pending.
- **Reject a proposal.** Open the rejection review, add a reason if useful, and confirm rejection. The audit trail records the decision and any reason supplied.

Proposal tools and agent conversations can request work or explain evidence. The owner makes the decision in the dashboard or a terminal. Both paths recheck scope, expiry, fingerprint, destination, and current preconditions through the same action executor and exclusion rules. Refresh the proposal if the evidence changed or another decision was recorded. Completion of an action records what ran or what the owner attested. Verify the expected proof and the final task result separately. The CLI, **Open terminal**, and **Copiar comando** remain available, including for owners connecting over SSH.

Open the proposal's verified origin to see the conversation where it was filed. Use **Ask an agent** to open the action's own conversation. It reopens the same conversation when you return. Type and send a question to start a turn. The assistant receives an abbreviated description of the proposal and can explain a condition or clarify proof. It has no tools or access to the other conversations. Return to **Acciones** to make a decision.

The dashboard assumes a trusted local owner, their browser, and their Crew installation. For remote access, use a loopback tunnel owned by the project user's account. The operating system can verify the peer account. A process's access to that account alone cannot verify that a person made a decision. Use a separate operating-system account for untrusted code.

## Decision history in tasks and conversations

Open **Decisiones registradas** in a task to see the owner's decisions from **Acciones** and `crew actions`. Each notice shows the recorded owner, decision time, and any manual observation or rejection reason. A later run or launch keeps its own status and completion time. The notice comes from Crew's action record and leaves the provider transcript intact.

Crew also shows the notice in the exact conversation that filed the proposal when it can verify the origin in the current project. Action help and any resulting session or flow have their own conversations. For an older proposal, Crew can use a single matching successful proposal receipt in the conversation. If the origin is ambiguous or unavailable, the decision remains visible in the task. Opening the history only reads the record and starts no agents or work.
