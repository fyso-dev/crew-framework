# Dagu workflow engine

Each new [task flow](flows.md) has one Dagu run from its first stage through completion. Dagu persists the dependency graph, selects the waiting step and processes returns. Crew owns project policy, agent execution, approvals, evidence and the local job queue. Independent [scheduled tasks](scheduled-tasks.md) keep their own timers.

## Start a project

Install [Dagu 2.25.2](https://github.com/dagucloud/dagu/releases/tag/v2.25.2) on the server's `PATH`. Crew uses the v1 API and [processless human tasks](https://docs.dagu.sh/writing-workflows/human-tasks) from this release. The npm package contains the Crew integration. Install the Dagu executable separately.

```sh
dagu version
crew ui --claude
```

In this source checkout use `npm run dev -- /absolute/path/to/project` on an initialized project. Open the displayed address, choose **Flujos** and **Reanudar**. DEV starts paused. Resuming also checks other due jobs in that project. A read-only UI, a paused scheduler or `CREW_SCHEDULER=0` will leave new work pending.

1. Save a template with `crew_save_flow` or configure `.crew/flows.json`. Saving alone starts nothing.
2. Use `crew_start_flow` with the template, task key and prompt. An owner-confirmed `crew-flow` action uses the same entry point. A response in `starting` means the task is reserved. Keep that task key.
3. The enabled scheduler starts a project-local Dagu process on an available loopback port when a run needs it. The first launch can take another scheduler pass. A running manual service for this project is reused.
4. Open the run in **Flujos** or inspect `ui_snapshot.flows[].dagu` for its name, run ID, step, iteration and pending transition. A successful run shows `completed` in Crew and `succeeded` in Dagu.

## Manual service and inspection

For a stable port or a service lifetime independent of the UI, start this command **before** enabling the scheduler. Use the same state root as Crew. The default port is 55127.

```sh
crew dagu --state-root /absolute/path/to/project --port 55127
```

From this source checkout substitute `node crew.mjs dagu` for `crew dagu`. Wait for `Dagu ready`. Keep the terminal open and stop it with Ctrl+C. The service alone runs no Crew workers. Multiple projects need distinct manual ports. To inspect history from a project root, use the name from the run view.

```sh
DAGU_HOME="$PWD/.crew/scheduler/dagu" dagu history "$DAG_NAME"
```

Each project has its own `.crew/scheduler/dagu/` directory (mode 0700). Crew starts `dagu start-all` on `127.0.0.1` with fresh Basic credentials, checks anonymous refusal and authenticated access, then publishes a private `connection.json` (mode 0600). The service removes the connection on shutdown and retains the run data. Keep this directory, `.crew/flows/` and `.crew/approvals/` private. Run `crew init` or a compatible `crew update` to add local Git exclusions to an existing project. Check for previously tracked files separately.

## External Dagu

A project that already runs Dagu can hand it to Crew. Set all three variables in the environment of the Crew server:

```sh
CREW_DAGU_URL=http://127.0.0.1:8080   # or http://[::1]:<port>
CREW_DAGU_USERNAME=<user>
CREW_DAGU_PASSWORD=<password>
crew ui --claude
```

The URL is exactly a loopback address and a port: no host name, credentials, path, query or trailing slash. Crew appends `/api/v1` and uses Basic authentication. A partial or unsafe set refuses to start the UI, and redirects are never followed.

With these settings Crew only calls the API. It does not start, stop or lock a Dagu service, does not create `.crew/scheduler/dagu/`, does not read `connection.json`, and `crew dagu` refuses to run. Definitions are sent inline with `crew-` run names, so nothing is written to the service's DAGs directory. While the service is unreachable, runs stay pending and Crew never falls back to a private one. Running, restarting and upgrading Dagu 2.25.2 is its owner's job.

**Credentials.** Crew reads them once and removes them from its environment before it starts workers, MCP servers, operator chats, board helpers or `crew run`. They are not written to `.crew/`, logs, errors or responses. A process of the same user can still inspect the server's original environment, so this is not a boundary against that user's other processes.

**Processes without the settings.** A server that holds them writes `.crew/scheduler/engine.json`, which only says that the project uses an external service, and registers its process under `.crew/scheduler/external-servers/`. MCP servers and terminals read it: a flow they start stays `starting` until the server picks it up.

Only that server calls Dagu. For an approval grant, a retry authorization, a retry or a recovery, the other process writes a request under `.crew/scheduler/dagu-requests/` (mode 0600, single use, expiring, at most 32 waiting) and waits for the answer. The request names the pid of its sender. The server looks that pid up in Crew's launch records and repeats every check on the task, attempt, commit, policy and supervisor itself. Without a running server, or without an answer in time, nothing is granted and the message says so. A change that the server had already started may still complete, so check the flow before asking again.

**Same user.** The caller checks prevent mistakes. They do not keep out a hostile process of the same user, including an agent that Crew launched, with either Dagu service. With an external service such a process can write a request that names another process's pid: the pid is not proof of identity. With the private service it can call Crew's flow functions itself, for example to authorize a retry as the supervisor. With both it can edit `.crew/flows/`. Run only agents you trust under the Crew user.

A server started without the settings starts no scheduler for such a project and says why. This also holds after the declaring server has stopped. To return to the private service, stop that server and run:

```sh
crew dagu --use-private
```

**Changing services.** Each new run records whether an external or the private service owns it, without URL or credentials. A run is never looked up or recreated on the other kind. A private run in a project that now uses an external service stops as `blocked` and says why. An open external run in a project that returned to the private service is kept as it is, with the reason, and continues when a server has the settings again. Runs without this record belong to the private service. Two external services are not told apart: if the URL changes to a different one, open runs are missing there and block.

**Designs.** A stage that waits for a person parks and resumes on an external Dagu as on the private one. Only a server with the settings can answer, approve, publish or discard such a design; another one says so and changes nothing. A blocked design that the private service left behind can still be discarded, without asking the external one about it. The opposite is refused: after `crew dagu --use-private`, a design that ran on the external Dagu cannot be discarded, and its task key stays taken, until a server has the external settings again.

## Lifecycle and recovery

Every stage is a `human.task` checkpoint for an external result. Crew automatically sends the verified job ID as its receipt. Only a project approval rule needs a person's decision. The graph contains generated stage IDs, dependencies, receipt schemas and permitted rewind targets. Worker prompts, role instructions, handoffs, board links and approval grants stay in Crew.

| Observed state | Behavior |
| --- | --- |
| `starting` | The run ID and template are stored before the first API call. Crew locates that same run or creates it with the reserved ID. |
| `queued` or `running` | Crew checks the exact graph, waiting stage and iteration before dispatch. Each attempt retains its job ID while waiting for capacity. |
| `waiting-human` | Dagu keeps the design checkpoint open while the person answers or reviews the plan. No agent runs. |
| `approval` | Dagu keeps the current checkpoint open. Only the owner's decision in Crew can grant the requested action for a new attempt. |
| `advancing` | Crew has saved the verified result. A scheduler pass completes the current node or requests a native push-back and checks the next waiting step. A full queue defers publication. |
| `blocked` | Check the recorded reason. A permitted manual retry uses the same checkpoint and a fresh worker. A conflicting run, changed graph or uncertain launch needs investigation, except as below. |
| `completed` | Crew has confirmed all nodes succeeded. Independent completion jobs may now run. Project closure and publishing retain their own checks. |
| `discarded` | The person dropped a design or a blocked flow. Crew ended the Dagu run and archived its own record. |

A rejected result follows only the configured `onRejected` route, within the project's return budget. Dagu advances the iteration of the affected steps together. A late result for a previous iteration cannot authorize a new attempt.

After a service outage, restore Dagu and resume the scheduler against the same project. Crew retries the saved intent with the original run ID and receipt. Check `dagu version`, the service owner's directory permissions and loopback access if the run stays pending. The automatic launcher backs off for one minute after failure. Avoid manually completing nodes, deleting private state or submitting the task again. A missing established run or an inconsistent checkpoint blocks progress. Dagu 2.25.2 can answer 404 for a moment while its queue resumes a run, so a run counts as missing only after the 404 persists through about two seconds of re-reads. The `blocked` event in the flow's timeline keeps the specific `cause`. Crew never recreates a dispatched worker to infer its result.

### When Dagu disagrees with proven work

Crew keeps going, instead of blocking, when Dagu lastingly disagrees about a run (missing, at another checkpoint or status, or refusing the completion with 400 or 409) and GitHub still backs the attempt:

- the CI wait of the attempt passed, and its check is still green on the same head of the open pull request; or
- the stage was accepted in a strict flow linked to a pull request, whose verified head and green checks still hold.

This applies while an accepted stage is being completed in Dagu, and while a passed CI result waits to resume its stage. Crew saves a `dagu-reconciled` event with the cause and the replaced run, opens a new Dagu run at the same stage under a new run ID, and ends the old one if Dagu lets it. Completing the earlier checkpoints runs no agent. It happens once per attempt: a second conflict blocks. If GitHub cannot be read, the flow waits and tries again. A changed head, a closed pull request, red CI, a push-back, another service, refused credentials or a response Crew cannot read still block. A flow that is already blocked is not recovered.

### Ending a discarded run

Dagu 2.25.2 cannot stop, delete or reject a run that is waiting at a human task. To end one, Crew completes the open checkpoint, which queues the run, and takes it off the queue. A run that Dagu dispatched first waits at its next checkpoint, where Crew does the same. Every stage is a human task, so completing one starts no work. Crew archives its record only after Dagu reports that nothing is left to run. A run ended this way stays in Dagu's history, is shown with an earlier attempt's state or disappears, depending on how far it got. Crew never reads it again.

Existing records without engine metadata continue under the original execution rules. No migration is required. A workflow cannot change engines during a run.

## Verify from source

`crew-ui/dagu-external.test.mjs` covers the external service. With `CREW_TEST_DAGU=1` it also starts an isolated `dagu start-all` with its own home and Basic authentication, and drives a flow through a return, a service restart and completion.

```sh
node crew.mjs run tests node --test crew-ui/dagu-local.test.mjs crew-ui/flows.test.mjs crew-ui/strict-flows.test.mjs crew-ui/approval-flows.test.mjs
CREW_TEST_DAGU=1 node crew.mjs run tests node --test crew-ui/dagu-spec.test.mjs crew-ui/flows.test.mjs crew-ui/design-flow.test.mjs
```

The first command uses isolated API fixtures. The second also validates the generated name and graph with the Dagu CLI and runs an isolated native service through a rejection, a return and a discard. It needs loopback and local socket access. Both exercise Crew without contacting an agent provider.
