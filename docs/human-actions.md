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
| `manual` | `instructions` for the agent that applies the solution after the owner accepts it. |

### Manual proposals

A `manual` proposal is work an agent applies once the owner accepts it. The owner reads only the title and the reason before deciding, so write them for a non-technical reader:

- `title`: the decision in one plain sentence, in the owner's language, without jargon.
- `why`: two short sentences.
- `instructions`: addressed to the agent that applies them, complete and self-contained. Say what to change, where, and what not to touch.
- `expectedProof`: what the agent checks before it reports the work as done.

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

To work from a terminal, use `crew actions list` and `crew actions show <id>` to inspect the project queue. Run `crew actions run <id>` or `crew actions reject <id>` from your own terminal. Review the complete action before typing the displayed confirmation. In the terminal, no agent applies a manual task: finish the instructions yourself and record what you observed. The terminal confirmation requires the owner's interactive session.

Use `crew actions list --task demo --status proposed` to filter by task and status. Use `crew actions show <id> --json` for the audit trail. Set `CREW_HUMAN_ACTION_TERMINAL=0` on the dashboard server to disable opening a local terminal from the page. Command copying remains available.

The dashboard supports Terminal on macOS and a local graphical terminal on supported Linux systems. In **Acciones**, a pending command, session or flow offers **Copiar comando** under **Ver detalles** to copy the command for execution or rejection. Manual proposals have no terminal controls in the page. If the browser blocks clipboard access, the command stays visible and can be selected manually. Paste a command with absolute paths into a terminal on the dashboard server, for example over SSH. If the command starts with `crew actions`, use a terminal in the project's directory with Crew available on `PATH`. Copying leaves the proposal pending. The CLI presents the action for confirmation before accepting a decision.

For a Crew session, the server records the launch adapter and working directory with the proposal. It includes them in the reviewed fingerprint. The agent cannot supply these fields. A different adapter or directory at launch stops the request. Inspect the proposed session name, role and directory before confirming.

If your project uses custom launch adapters, configure `CREW_LAUNCH_ADAPTERS` in the terminal where you make the decision. Restricted sessions cannot load custom adapters. They can propose a session using their own verified launch record. Ask the operator to propose a different session name if Crew cannot verify its destination.

Crew stores one private directory per action under `.crew/human-actions/`. Decisions apply to the reviewed item only. An expired, rejected, already running or terminal action cannot be run again. A changed precondition requires a fresh proposal. A success records the outcome of the command or launch. Check the named proof and the actual session or flow result separately before closing the task.

| Status | Meaning |
| --- | --- |
| `proposed` | An agent sent a request. The owner can inspect it, run it or reject it. |
| `approved` | The owner confirmed this request and Crew is checking the conditions. |
| `running` | The command or launch is in progress, or an agent is applying a manual proposal. |
| `done` | Read the result and verify the named proof. A session or flow may still have work to do. |
| `failed`, `expired`, `rejected` | Inspect the reason. Review any partial effects before requesting a new action. |

For the example above, the owner should see `echo` with exactly one argument, `ok`, and the expected project directory. After confirmation, check that `show` reports `done`, exit code 0, the output `ok`, a timestamp and the local account. The next operator status should show the outcome and remove the request from the pending list.

## Dashboard decisions and agent help

The owner opens **Acciones** in the selected project. Each pending card shows the title, the reason, what happens on acceptance, and two buttons: **Aceptar** and **Rechazar**. A command card also shows the exact command and directory, and any card with preconditions shows them. One click decides: Crew reviews the proposal, checks that it still matches what the card showed, and records the decision. **Añadir un comentario** is optional: on acceptance it goes to the agent, on rejection it is the reason. **Ver detalles** holds the instructions, expected proof, identifiers, origin links, terminal commands and the question to an agent.

- **Commands, sessions and flows.** Crew binds the decision to the reviewed fingerprint and runs preconditions in order. Commands and preconditions run with closed input. Use the terminal workflow for programs that require interactive input. Sessions and flows use their normal launch and admission rules.
- **Manual proposals.** Accepting one queues a single job for the project operator, in a new thread with the operator's tools. The action stays `running` until the job ends. **Ver qué está haciendo** opens the thread. The agent first checks whether the work is already done, does only what the instructions say within the project Goal, and ends with `CREW_ACTION: DONE`, `FAILED` or `NEEDS_PERSON`. Only `DONE` records `done`. A missing final line, a failed or cancelled job, or a server restart records `failed`. A server without the Claude operator refuses the acceptance and leaves the proposal pending.
- **When a person has to act.** **Necesita algo de ti** shows the step the agent asked for. Do it and click **Ya lo hice, continuar**.
- **Trying again.** A failed or expired manual proposal offers **Volver a intentar**. It files a copy with a new ID and expiry, then reviews and accepts it in the same click. Crew refuses while an identical proposal is open or the earlier agent is still working.
- **Rejecting.** **Rechazar** records the decision and the comment, and starts nothing.
- **When the browser cannot decide.** The page says whether decisions are turned off on the server or this page lacks its decision session. In the second case **Recargar para decidir** opens the page again from its own origin, which a login redirect or a link from another site may not have done.

Proposal tools and agent conversations can request work or explain evidence. The owner makes the decision in the dashboard or a terminal. Both paths recheck scope, expiry, fingerprint, destination, and current preconditions through the same action executor and exclusion rules. Refresh the proposal if the evidence changed or another decision was recorded. Completion of an action records what ran or what the owner attested. Verify the expected proof and the final task result separately. The CLI remains available, including for owners connecting over SSH, and commands, sessions and flows also keep **Abrir terminal** and **Copiar comando**.

Open the proposal's verified origin to see the conversation where it was filed. Use **Preguntar al agente** under **Ver detalles** to open the action's own conversation. It reopens the same conversation when you return. Type and send a question to start a turn. The assistant receives an abbreviated description of the proposal and can explain a condition or clarify proof. It has no tools or access to the other conversations. Return to **Acciones** to make a decision.

The dashboard assumes a trusted local owner, their browser, and their Crew installation. For remote access, use a loopback tunnel owned by the project user's account. The operating system can verify the peer account. A process's access to that account alone cannot verify that a person made a decision. Use a separate operating-system account for untrusted code.

## Decision history in tasks and conversations

Open **Decisiones registradas** in a task to see the owner's decisions from **Acciones** and `crew actions`. Each notice shows the recorded owner, decision time, any comment or rejection reason, and whether an agent applied a manual proposal. A later run or launch keeps its own status and completion time. The notice comes from Crew's action record and leaves the provider transcript intact.

Crew also shows the notice in the exact conversation that filed the proposal when it can verify the origin in the current project. Action help and any resulting session or flow have their own conversations. For an older proposal, Crew can use a single matching successful proposal receipt in the conversation. If the origin is ambiguous or unavailable, the decision remains visible in the task. Opening the history only reads the record and starts no agents or work.
