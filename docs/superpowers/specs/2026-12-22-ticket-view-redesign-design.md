# Ticket view redesign: say what stops the ticket and what to do next

Status: approved by the operator on 2026-12-22.

## Intent

The operator asked for the ticket view of the Crew dashboard to be refined until it looks more professional, using independent UX reviewers. Three reviewers (information architecture, visual system, interaction and copy) worked separately from screenshots and source, and agreed on the cause: the screen records activity, but its states contradict each other and it does not say what needs attention.

The operator approved the scope and order below. They have not said whether they mostly open a ticket to unblock it or to read what agents did. This design assumes unblocking; that is our assumption.

## Problems, with evidence

- A blocked stage is drawn in purple because the current-stage style overrides the status color. The same ticket shows "Ejecución finalizada" in green: `executionState` reads only the process exit, not the flow result.
- `renderTaskGantt` says "Revisá el motivo en Flujos" without a link. Dagu reasons are translated in the ticket view (`daguReasons`), but the remaining translations and "Relanzar paso" exist only in Flujos (`renderProjectFlows`, `flowRunRow`).
- Messages start about 485-540 px down. At 1100x800 they get about 240 px; at 390x844 they are outside the first screen.
- Text goes down to 10 px, button shapes are mixed, and tool calls look as heavy as messages.

## Goals

- One status per ticket, with the same meaning and color everywhere.
- A ticket that needs attention shows cause and available action without leaving the view.
- With a conversation open on a typical blocked ticket (header, notice, stage line), messages get at least 60% of the viewport height at 1600x1000 and at least 50% at 1100x800. Approval cards, worktree alerts and the supervisor form may reduce this; pull requests and review result share one compact row.
- At 390 px, the ticket and its status appear in the first screen.

## Non-goals

- Redesigning the content of Seguimiento, Tablero, Acciones, Flujos, Mi Crew, Mejora continua or Token Saver. They inherit colors, controls and navigation.
- Changing flow rules, permissions, stored data or server endpoints.
- A framework, a build step, a new font or a dark theme.

## Anti-goals

- Hiding a pending approval, or any existing function.
- Inventing a cause or status, or inferring one from message text.
- Offering a retry that Flujos would not offer.

## Approaches

1. **A, polish only.** Lowest risk, but keeps the lack of space and the dead-end blocker.
2. **B, reorder the ticket view.** Includes A. Fixes the main problem, but leaves the sidebar, operator and phone layout.
3. **C, full screen redesign.** Includes A and B. Touches the shared shell.

The operator picked A and C. Since C contains B, the work ships as three deliveries in the order A, B, C. Each is usable alone and is reviewed by the operator before the next starts.

## Ticket status

One shared function supplies the header pill, sidebar dot, notice and "Requieren atención". The first match wins:

1. Flow awaiting approval, or flow blocked.
2. Uncertain execution: a task lock whose process cannot be verified (today's "Estado incierto").
3. Review queue entry in `waiting` ("Requiere intervención").
4. Any other flow status.
5. Without a flow: local task status `blocked` or `approval`, then process state (running, failed, finished), then the local task status label.

Cases 1-3, and `blocked` or `approval` in case 5, need attention. The configured task stage stays visible as a neutral label; it does not compete with the status. A step without an end that is not live says "Estado sin confirmar" in neutral and does not raise the notice by itself.

## Delivery 1: polish

- **Type:** title 20/28 semibold; section 15/20 semibold; message 14/22; controls and rows 13/20 medium; metadata 12/16. Minimum 12 px; counters may use 11 px.
- **Space and shape:** steps 4, 8, 12, 16, 24. One 16 px inner margin in the center column. Existing radius tokens: `r1` code and tags, `r2` buttons, selects and rows, `r4` panels, `pill` only statuses and counters. Shadows only on menus and dialogs.
- **Buttons:** 32 px high, 28 px compact, at least 44 px on touch. Primary (one per zone), secondary, ghost, danger. One disclosure marker.
- **Status color:** blocked or failed red; waiting or approval amber; running purple; completed green; stage names and pending neutral. Selection uses only the light tint and side bar and never replaces a status color.
- **Status source:** the function above replaces the current sidebar dot logic. The running dot changes from green to purple for all tickets.
- **Execution label:** a finished process says "Terminó" in neutral. It adds "Etapa bloqueada" or "Etapa rechazada" only if a flow timeline event for the same `sessionId` says so. A failed process says "La ejecución falló".
- **Messages:** agent text without a bubble, 760 px maximum; author shown only when it changes. The initial assignment uses the light tint and is collapsed to a few lines with "Ver encargo completo". Tool calls are one quiet row; errors stay red.
- All text and its background reach WCAG AA contrast (4.5:1).

## Delivery 2: ticket view

```
ETP-6260 [· title if known]            [Bloqueado]  [⋯]
! Bloqueado en Publicación: {reason}
  [Relanzar paso]  [Ver conversación]  [Ver flujo]
✓ Contexto - ✓ Desarrollo - ✓ Revisión - ✓ QA - ! Publicación  [▾]
← Conversaciones   shipper · Terminó · Etapa bloqueada   [↗]
  messages
```

- **Notice:** shown for every status that needs attention. CI wait, and a flow that is not blocked but has a recorded reason (for example, Dagu unavailable), use a quieter one-line version without an alert color. If several apply, the first by status order is the headline and the rest are listed below it. Flujos and this notice share the reason translations and action conditions. An unknown reason is shown as recorded. With no reason: "No hay una causa registrada", plus the link to the latest conversation. For `CREW_RESULT: BLOCKED`: "El agente se detuvo. Leé su último mensaje."
- **Retry:** same condition, wording and request as Flujos, including "Revalidar salida".
- **Approval:** the full card stays visible, with target, commit, risk, comment and both decisions, even with a conversation open.
- **Stages:** one line. Each stage opens its latest execution if one can be linked; otherwise it is plain text. ▾ opens the current full timeline, with retries, queue time and executions outside the flow. Tickets without a flow show no stage line.
- **Ticket controls:** starting, stopping, continuing and verified closing stay visible when available. The stage selector stays visible only when it can be changed; otherwise the menu explains in text why it is locked.
- **⋯ menu:** personal note, archive or restore, last delivery, Dagu details, tokens and Crew instructions. Unsaved-note warnings remain visible outside it.
- **Also kept in view when present:** pull requests, review result, worktree alerts, board sync errors.
- **Title:** shown only if already present in the data the page receives.
- **Conversation:** Volver, Escape and browser Back lead to the same list without duplicate history entries. Escape does not close while a draft has text. Focus and scroll return to the source row. New messages scroll only when following and near the end; otherwise show "N mensajes nuevos ↓". "En vivo" becomes "Seguir mensajes nuevos". Status changes are announced; individual messages are not.

## Delivery 3: rest of the screen

- **Sidebar:** tickets that need attention come first under "Requieren atención", five at a time with "Ver todos". This group ignores the stage filter, so a filter cannot hide a blocker, and includes blocked flows with no recent activity. Other tickets keep the current stable order and filter. The review queue and "Detener cola" sit in their own block, apart from navigation.
- **Operator:** the panel always names its destination next to the message box: "Ticket ETP-6260", "Operador global" or, when no ticket is open, an existing "Hilo sin tarea". All keep their separate threads and drafts. The supervisor question form is a different conversation and stays inside the agent conversation. The ticket chat moves from its header disclosure into this panel; opening a ticket selects its chat, and the operator can switch.
- **851-1100 px:** the operator is a drawer opened by a button that shows pending activity; navigation stays.
- **Up to 850 px:** ticket first, one column. Sessions and operator open from buttons. Stages read "5/5 Publicación ▾".
- Adjustable widths, saved widths and `#ticket&session` links keep working.

## Constraints

- `crew-ui/index.html` is one vanilla file, and its CSS has several override passes. Consolidate the rules of each component touched instead of adding another pass or `!important`. Scope shared classes such as `.bubble`, `.pill` and `.thread-row`.
- UI text is neutral Spanish, without voseo. Code, commits and docs are English.
- The live dashboard reloads when its source changes, so work happens in this separate worktree and reaches the live checkout only with the operator's approval.

## Verification, per delivery

- Full `node --test` run compared with a baseline taken before the first change. Tests that assert changed text or structure are updated with the same intent, never removed.
- New tests cover status mapping, notice conditions, retry parity with Flujos, history behavior and visible approvals.
- Before and after screenshots at 1600x1000, 1100x800 and 390x844 using fixed sample data for: running, blocked with and without reason, approval, CI wait, completed and no flow.
- Keyboard pass and contrast check.
- Verification never presses retry, approve, stop or send against the live project.

## Calls made while writing

These are the author's proposals, not the operator's decisions: the status order, running in purple instead of green, "Requieren atención" ignoring the filter, the collapsed assignment, moving the ticket chat into the operator panel, and renaming "En vivo".

## Left to the builder

Function boundaries, class names, menu and drawer implementation, exact number of collapsed assignment lines, and how sample data is served.
