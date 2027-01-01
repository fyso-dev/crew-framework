# GitHub webhook (Factory)

Crew Factory can receive a small, signed GitHub event without running the dashboard or adding another workflow engine. The receiver is an explicit CLI process, disabled unless its owner starts it. It listens only on IPv4 loopback; it does not create a public listener, change Caddy, register a GitHub webhook, or request credentials.

## Start with receipts only

From the root of a Git checkout, create a trusted local JSON file (for example, outside the checkout; never store a secret in it):

```json
{
  "repository": "owner/repo",
  "secretEnv": "CREW_WEBHOOK_SECRET",
  "port": 8787,
  "events": ["issues.opened"]
}
```

This accepts repository webhooks for newly opened issues and GitHub's signed setup ping. No issue, agent, task, queue or PR is created. To allow only ping, set `events: []`. The optional `mode` defaults to `record`. The port defaults to 8787; 0 requests an ephemeral local port.

Provide the referenced secret to the receiver using your normal secret manager or process environment, with at least 32 bytes of random secret material (maximum 512). The name must start with `CREW_WEBHOOK_`. Do not put the value in the command line, JSON, logs, Git or an agent prompt. The CLI removes webhook environment variables from its process environment before launching Git or the native inbox worker.

```sh
crew-factory webhook /path/to/webhook.json
# Source checkout equivalent:
node factory/bin/crew.js webhook /path/to/webhook.json
```

The command prints `Webhook: http://127.0.0.1:8787/webhooks/github` (or the chosen port). Startup errors use the Factory CLI’s Spanish diagnostics and omit configuration contents, paths and credentials. There is no public endpoint as installed. If the owner later decides to connect GitHub:

1. Put a trusted HTTPS reverse proxy in front of **only** `POST /webhooks/github`, preserving the request body bytes and GitHub signature/delivery/event headers. Do not forward the dashboard or bypass its hosted login boundary. Limit request size and rate at the proxy too. Keep the backend on loopback.
2. In the selected repository's GitHub Settings → Webhooks, add the HTTPS URL, content type `application/json`, the same secret, SSL verification enabled and the **Issues** event only. The signed ping should receive a successful response. Do not use an organization-level hook in this first version.
3. Check local receipts. Only after the intended repository and policy are verified may the owner enable inbox mode.

The receiver verifies `X-Hub-Signature-256` (HMAC SHA-256 over exact raw bytes, constant-time comparison), `X-GitHub-Delivery`, `X-GitHub-Event`, repository and action. It accepts JSON bodies up to 256 KiB; it rejects unsigned, invalid, mismatched, unsupported or oversized requests. HTTP 202 means **durable receipt**, not task completion or even eligibility. An identical delivery returns 200; a reused delivery ID with different content is refused. Other failures return a generic error without reflecting payloads.

## Opt in to one existing inbox pass

The same settings can explicitly map the selected event to Factory's existing GitHub inbox:

```json
{
  "repository": "owner/repo",
  "secretEnv": "CREW_WEBHOOK_SECRET",
  "port": 8787,
  "events": ["issues.opened"],
  "mode": "inbox",
  "inbox": {
    "source": {"type": "github", "repository": "owner/repo", "label": "crew-ready"},
    "task": {
      "files": ["src/example.js"],
      "checks": [["npm", "test"]],
      "workflow": {"mode": "supervised"}
    }
  }
}
```

Adapt the existing, trusted inbox task contract to the checkout, including scope or exact files, checks and criteria. The MVP accepts a single repository, requires its canonical GitHub origin fetch and push URL to match and refuses automatic approval mode or a different publication repository. The configured GitHub read access must exist independently; the webhook secret is not an API token. The native inbox reads **only** the delivered issue number using its existing `gh` read path, verifies the repository, open status, configured label and acceptance criteria, and uses local policy for all work. It does not trust the event body as a command, instruction, scope or model setting. A labeled, eligible issue can enter the existing queue and plan; implementation still waits for human approval. A GitHub issue author or webhook does not obtain approval, execution permission or publication authority.

The HTTP receiver sends its receipt before the asynchronous native inbox worker runs. The worker does not receive the secret or original webhook body. No second task scheduler, queue, or agent protocol is added; Factory keeps its normal task revisions, approvals, worktrees and run records. If an issue lacks the configured label or acceptance criteria at intake time, it is not launched. Only `issues.opened` is supported; later edits/labels/reopens are not triggers in this MVP. Use the normal inbox to process later eligibility changes.

## Recovery and disabling

Receipts live in the checkout's Git common directory under `crew-runs/webhooks/` with private file and directory permissions. Each delivery is immutable; it records only the identifiers, action, policy digest, body digest and receipt time. The original payload, secret, issue description and command arguments are not logged there. An atomic claim per repository/issue prevents a second native pass even for different delivery IDs or simultaneous receivers. When a mapped delivery is pending, a restart can recover it only under the exact same local policy. A record-only or changed-policy receipt is never upgraded automatically.

A claim always precedes dispatch. If the process crashes after claiming but before the outcome is known, it intentionally does **not** relaunch on restart: the owner checks `crew-factory queue status` and existing run evidence, then uses the normal inbox/recovery procedure if warranted. Results record only `pass-finished`, `pass-failed`, or `interrupted`; a finished pass may have found no eligible issue, or a run may still wait for approval. The receiver caps persisted deliveries at 10,000; it refuses further new deliveries rather than silently deleting deduplication evidence. Plan retention and archive only after confirming no old redelivery can cause an unintended launch.

Stop the CLI (Ctrl+C) and disable the configured GitHub webhook/proxy route to stop intake. Stopping the receiver does not cancel or approve existing native Factory runs. Use Factory's normal controls for those. No public hosting, webhook credentials, GitHub setup, live provider or production access is required or performed by this code.
