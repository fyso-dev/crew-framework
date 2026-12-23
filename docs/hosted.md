# Hosted mode

Hosted mode serves the dashboard of one project behind a login proxy. Crew listens on a private Unix socket and opens no TCP port. Without these settings the dashboard stays on IPv4 loopback, and identity headers are never read.

## Settings

Crew reads them from the environment when `crew ui` starts, then removes them so that the processes it starts do not receive them.

| Variable | Value |
|---|---|
| `CREW_UI_SOCKET` | Absolute path of the Unix socket. |
| `CREW_UI_ORIGIN` | The one public origin: scheme, host and a non-default port, lower case, with no credentials, path or trailing slash. See [Public origin](#public-origin). |
| `CREW_UI_ADMIN_USERS` | Administrators by exact `Remote-User`, comma-separated. Case matters. No spaces around commas, wildcards (`*`, `?`), duplicates or empty entries. |
| `CREW_UI_ADMIN_GROUP` | Administrators by group, one name. |
| `CREW_UI_APPROVALS` | `1` enables decisions in the browser. The default, `0`, disables them. Read [Browser decisions](#browser-decisions) first. |

Set `CREW_UI_ADMIN_USERS`, `CREW_UI_ADMIN_GROUP` or both. A person in either is an administrator. A proxy that sends no groups needs the user list.

```sh
CREW_UI_SOCKET=/tmp/crew-example.sock CREW_UI_ORIGIN=https://crew.example.test \
CREW_UI_ADMIN_USERS=alice crew ui --claude
```

If any of these variables is set, even to an empty value, Crew starts in hosted mode or not at all. It refuses to start if the socket or origin is missing, no administrator is configured, a value is invalid, `CREW_UI_PORT` is set, or the socket is unsafe:

- The parent must be either a directory owned by the Crew user that the group and others cannot write to, or a sticky directory owned by root, such as `/tmp`. A link to a directory is accepted only if root owns the link and it leads to a sticky directory of root, as `/tmp` does on macOS.
- An existing file is replaced only if it is a private socket of the Crew user with no process listening. Anything else is left in place.
- The path can be at most 103 bytes.

The socket has mode `0600` and is removed when the server closes. Unix sockets are required, so native Windows is not supported.

In a shared directory such as `/tmp`, another user can create the path first. Crew then refuses to start and leaves the file in place.

## Public origin

The origin must be one that browsers treat as a secure context, because they send the `Sec-Fetch-*` headers that Crew checks only there:

- `https://`, with any host;
- `http://`, only on `localhost` or a `*.localhost` name.

Other plain HTTP origins, including IP addresses such as `http://127.0.0.1`, are refused at startup.

## The proxy

The proxy must run as the Crew user, or it cannot open the socket. For every request it must:

- Remove any `Remote-User` and `Remote-Groups` sent by the client, and set them from its own login. `Remote-User` is printable ASCII, up to 254 characters. `Remote-Groups` is a comma-separated list; it is needed only for people admitted by group.
- Forward the public `Host` and the browser's `Origin`.

A request with a missing or empty `Remote-User`, a repeated identity header, a person who is not an administrator, another `Host`, or a write with another `Origin`, gets `403`. This includes the page and event streams. The same-origin, `X-Crew-Request`, content type and body checks of each route also apply.

The proxy may add `X-Forwarded-For`, `X-Forwarded-Proto` and `X-Forwarded-Host`, as Caddy does by default. Crew never reads them. Flow and board decisions and the design routes refuse other `X-` headers and `Forwarded`, so the proxy must not add them.

A minimal Caddy site that signs every visitor in as one user, only to show the shape; a real gateway sets the headers from its login:

```caddyfile
http://crew.localhost:8080 {
	reverse_proxy unix//tmp/crew-example.sock {
		header_up Remote-User alice
		header_up -Remote-Groups
	}
}
```

## Browser decisions

The socket keeps out other system users. It does not keep out a process of the same user, including an agent that Crew launched: such a process can open the socket and send any identity. Crew has no secret that the proxy could add and such a process could not read, so browser decisions are **disabled by default** in hosted mode: flow approvals, board decisions, running or rejecting a human action, answering, approving, publishing, restoring or discarding a design, and closing an unfinished new-task request or confirming the issue it takes. Decide in the owner's terminal instead (see [human actions](human-actions.md)). Retrying or [discarding a blocked flow](flows.md#discarding-a-blocked-flow) is not one of these decisions: an administrator can do both.

A design has no terminal command, so without this setting none starts. **Nueva tarea**, `crew_new_task` and any direct start of a flow with an interactive stage (`crew_start_flow` from the operator or an outside agent, and an approved `crew-flow` action) are refused before an issue is created or a task is reserved, and the page says so before anything is typed. An agent cannot propose such a `crew-flow` action either. A design that already exists can be read, and waits.

The processes that do not see the server's settings read `.crew/scheduler/browser-decisions-off.json`, which the hosted server writes. It stays after that server stops, until a server that takes browser decisions (loopback, or hosted with `CREW_UI_APPROVALS=1`) starts for the project.

Set `CREW_UI_APPROVALS=1` only if every process of the Crew user is trusted with the owner's decisions, for example when the proxy and Crew run under a user that runs no agents and Crew does not launch any. Commands listed in [`flowPolicy.agentCommands`](flows.md#commands-a-stage-may-run) run code an agent wrote as the Crew user, so such a list counts as running an agent with that access. Then:

- A decision needs the session cookie from loading the page as that person. Another person's session and a repeated request are refused.
- The record keeps the authenticated `Remote-User`: the actor of a human action, `person` in the flow approval history, in the design's approval, answers and history and in a closed new-task request, `confirmedBy` in a request whose issue was confirmed, and `by` in the board decision. Publishing a design again records no person of its own: the approval it retries has one.
- A server started from an agent session still refuses browser decisions.

## Differences from the loopback dashboard

- Only the project Crew was started for is available. Adding and switching projects is disabled, and `--global` ignores the saved project list.
- There is no TCP port, so operator tools cannot ask the running server for its scheduler state and runner version. They report what the project records.
- Every admitted person is an administrator of the project. With `--claude`, that includes the project operator, which runs commands on the server without approval prompts (see [operator chat](operator-chat.md)).
- "Open a terminal" for a human action opens it on the server machine, not on the person's computer.
