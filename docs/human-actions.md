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

Use `crew actions list` and `crew actions show <id>` to inspect the project queue. Run `crew actions run <id>` or `crew actions reject <id>` from your own terminal. The dashboard opens the same decision in a local terminal. Review the complete action before typing the displayed confirmation. For a manual task, finish the instructions and record what you observed. An agent session or a noninteractive input cannot confirm.

Use `crew actions list --task demo --status proposed` to filter by task and status. Use `crew actions show <id> --json` for the audit trail. Set `CREW_HUMAN_ACTION_TERMINAL=0` on the dashboard server to keep the buttons in manual CLI mode.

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

This boundary assumes a trusted local owner and installation. A process with the owner's full operating system access could modify the installation or its state. Isolate untrusted code under a separate account.
