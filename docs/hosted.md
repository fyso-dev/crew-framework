# Hosted mode

Hosted mode serves the dashboard of one project behind a login proxy. Crew listens on a private Unix socket and opens no TCP port. Without these settings the dashboard stays on IPv4 loopback, and identity headers are never read.

## Settings

Crew reads them from the environment when `crew ui` starts, then removes them so that the processes it starts do not receive them.

| Variable | Value |
|---|---|
| `CREW_UI_SOCKET` | Absolute path of the Unix socket. |
| `CREW_UI_ORIGIN` | The one public origin, such as `https://crew.example.test`: scheme, host and a non-default port, with no path or trailing slash. |
| `CREW_UI_ADMIN_GROUP` | The group a person needs, one name. |
| `CREW_UI_APPROVALS` | `1` enables decisions in the browser. The default, `0`, disables them. Read [Browser decisions](#browser-decisions) first. |

```sh
CREW_UI_SOCKET=/path/to/private/crew.sock CREW_UI_ORIGIN=https://crew.example.test \
CREW_UI_ADMIN_GROUP=admins crew ui --claude
```

Crew refuses to start if only one of the socket and origin is set, if `CREW_UI_PORT` is set, if the origin is not a bare `http` or `https` origin, or if the socket is unsafe:

- The parent must be a real directory owned by the Crew user that the group and others cannot write to.
- An existing file is replaced only if it is a private socket of the Crew user with no process listening. Anything else is left in place.
- The path can be at most 103 bytes.

The socket has mode `0600` and is removed when the server closes. Unix sockets are required, so native Windows is not supported.

## The proxy

The proxy must run as the Crew user, or it cannot open the socket. For every request it must:

- Remove any `Remote-User` and `Remote-Groups` sent by the client, and set them from its own login. `Remote-User` is printable ASCII, up to 254 characters. `Remote-Groups` is a comma-separated list that includes the admin group.
- Forward the public `Host` and the browser's `Origin`.

A request with a missing, repeated or empty identity header, without the admin group, with another `Host`, or a write with another `Origin`, gets `403`. This includes the page and event streams. The same-origin, `X-Crew-Request`, content type and body checks of each route also apply.

### Plain HTTP

Browsers send `Sec-Fetch-*` headers only over HTTPS or on `localhost` and `*.localhost` names. On another plain HTTP domain, the page, the event stream, the catalog, task status changes and supervisor questions work. Features that require those headers are refused with `403`:

- the list and history of human actions, and every browser decision;
- task inspection.

Use an HTTPS origin to get them.

## Browser decisions

The socket keeps out other system users. It does not keep out a process of the same user, including an agent that Crew launched: such a process can open the socket and send any identity. Crew has no secret that the proxy could add and such a process could not read, so browser decisions are **disabled by default** in hosted mode: flow approvals, board decisions and running or rejecting a human action. Decide in the owner's terminal instead (see [human actions](human-actions.md)).

Set `CREW_UI_APPROVALS=1` only if every process of the Crew user is trusted with the owner's decisions, for example when the proxy and Crew run under a user that runs no agents and Crew does not launch any. Then:

- A decision needs the session cookie from loading the page as that person. Another person's session and a repeated request are refused.
- The record keeps the authenticated `Remote-User`: the actor of a human action, `person` in the flow approval history, and `by` in the board decision.
- A server started from an agent session still refuses browser decisions.

## Differences from the loopback dashboard

- Only the project Crew was started for is available. Adding and switching projects is disabled, and `--global` ignores the saved project list.
- There is no TCP port, so operator tools cannot ask the running server for its scheduler state and runner version. They report what the project records.
- Every admitted person is an administrator of the project. With `--claude`, that includes the project operator, which runs commands on the server without approval prompts (see [operator chat](operator-chat.md)).
- "Open a terminal" for a human action opens it on the server machine, not on the person's computer.
