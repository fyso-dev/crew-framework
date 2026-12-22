# Ticket View Attention (Delivery 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The ticket view says what stops the ticket, offers the available action, and gives the conversation most of the height.

**Architecture:** `crew-ui/ticket-status.mjs` gains the shared reason translations, the retry rule and a pure notice model. `index.html` renders a status pill, a notice, a one-line stage list and a `⋯` menu from existing nodes, so handlers and drafts survive.

**Tech Stack:** Vanilla HTML/CSS/JS, `node:test`, `node:vm`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-22-ticket-view-redesign-design.md`, sections "Ticket status" and "Delivery 2". Requires Delivery 1.

## Global Constraints

- UI text is neutral Spanish, without voseo. Code, commits and docs are English.
- No framework, build step, endpoint, permission or stored-data change.
- Consolidate the rules of each component touched. Add no override pass and no `!important`.
- Never infer a status or cause from message text. Never offer a retry that Flujos would not offer.
- A pending approval card stays fully visible, also with a conversation open.
- Move existing nodes; do not duplicate controls or their ids.
- Messages get at least 60% of the viewport at 1600x1000 and 50% at 1100x800 on the `blocked` sample with a conversation open.
- Work only in this worktree. Send only GET requests to port 55126.
- Update tests with the same intent; never remove them.
- Commit through `node crew.mjs run commit git commit -m '<message>' -- <paths>`, ending with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. A retry started from the notice shows its progress and result there, and cannot be sent twice (Task 2).
2. A polling refresh keeps the approval comment, its focus and an open `⋯` menu (Tasks 2 and 4).
3. An unknown reason is shown as plain text exactly as recorded (Task 1).
4. Opening a shared `#ticket&session` link and pressing Volver shows the list instead of leaving the page (Task 5).
5. A stage without a linked execution is text, never a dead link (Task 3).

---

### Task 1: Notice rules

**Files:** Modify `crew-ui/ticket-status.mjs`, `crew-ui/index.html` (`daguReasons`, the `reasons` map in `renderProjectFlows`, the retry button in `flowRunRow`). Test `crew-ui/ticket-status.test.mjs`.

**Interfaces, produced:**
- `flowReasons` (all translations, Dagu ones included) and `flowReason(reason) -> string`, which returns unknown reasons unchanged
- `retryAction(flow) -> null | {label}`; label is `Revalidar salida` when `recoverExit`, otherwise `Relanzar paso <step>`
- `ticketNotice({flow, locks, queue, taskStatus, taskLabel, steps, stageName}) -> null | {tone, title, body, retry, details:[{title, body}]}`; tone is `down`, `warn` or `quiet`

- [ ] **Step 1: Write the failing tests**

```js
const blocked = extra => ({status:'blocked', step:5, steps:Array(5).fill({}), reason:'', attemptId:'a', canRetry:true, ...extra})
const notice = flow => ticketNotice({flow, stageName:'Publicación'})
test('retry follows the Flujos condition', () => {
  assert.deepEqual(retryAction(blocked()), {label:'Relanzar paso 5'})
  assert.deepEqual(retryAction(blocked({recoverExit:true})), {label:'Revalidar salida'})
  for (const flow of [undefined, blocked({canRetry:false}), blocked({attemptId:null}), blocked({status:'approval'}), blocked({status:'waiting-ci'})])
    assert.equal(retryAction(flow), null)
})
test('a blocked ticket explains its cause', () => {
  assert.equal(notice(blocked()).title, 'Bloqueado en Publicación')
  assert.equal(notice(blocked()).body, 'No hay una causa registrada.')
  assert.equal(notice(blocked({reason:'CREW_RESULT: BLOCKED'})).body, 'El agente se detuvo. Leé su último mensaje.')
  assert.equal(notice(blocked({reason:'Return limit reached'})).body, 'Se alcanzó el límite de retornos.')
  assert.equal(notice(blocked({reason:'<b>raro</b>'})).body, '<b>raro</b>')
  assert.equal(notice(blocked()).tone, 'down')
})
test('quiet and combined notices', () => {
  assert.equal(notice({status:'running', reason:''}), null)
  assert.equal(notice({status:'completed', reason:''}), null)
  assert.equal(notice({status:'running', reason:'Dagu API connection is unavailable'}).tone, 'quiet')
  assert.equal(notice({status:'waiting-ci', ciWait:{check:'build', deadlineMs:0}}).tone, 'quiet')
  assert.equal(notice({status:'approval'}).title, 'Esperando tu autorización en Publicación')
  const both = ticketNotice({flow:blocked(), locks:[{state:'unknown', cause:'command_mismatch'}], queue:{status:'waiting'}, stageName:'Publicación'})
  assert.equal(both.title, 'Bloqueado en Publicación')
  assert.deepEqual(both.details.map(item => item.title), ['Estado incierto', 'Requiere intervención'])
})
```

- [ ] **Step 2: Run** `node --test crew-ui/ticket-status.test.mjs`. Expected: FAIL, missing exports.
- [ ] **Step 3: Implement.** The uncertain text is "No podemos comprobar si una tarea sigue en ejecución. Crew no la libera sola."; put the raw `cause` in parentheses at the end when present. Keep the Flujos wording except for `CREW_RESULT: BLOCKED`, which changes in both places. The return-limit case (`returnLimitReached`) says "Se alcanzó el límite de devoluciones. Hace falta la autorización de un supervisor.". Flujos uses `flowReason` and `retryAction`; delete the duplicated map and condition.
- [ ] **Step 4: Run** `node --test crew-ui/ticket-status.test.mjs crew-ui/crew-ui.test.mjs crew-ui/approval-ui.test.mjs crew-ui/strict-ui.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Share flow reasons and retry rules with the ticket view`.

### Task 2: Status pill and notice

**Files:** Modify `crew-ui/index.html` (header markup, `renderTaskGantt`, `renderTicketPlacement`, `retryFlowStep`). Create `crew-ui/ticket-notice-ui.test.mjs`.

**Interfaces:** Consumes Task 1. Produces `renderTicketNotice(visible)`, nodes `#ticket-state` (pill beside the title) and `#ticket-notice`, and `latestExecution(ticket) -> sessionId | ''` with a readable conversation.

- [ ] **Step 1: Write the failing tests** in `node:vm` with a fake DOM, as `review-queue-ui.test.mjs` does. Cover: blocked with `canRetry` shows "Relanzar paso 5", "Ver conversación" and "Ver flujo"; without `canRetry` there is no retry button; without a readable conversation there is no "Ver conversación"; while `retryingFlows` has the ticket the button is disabled and the feedback text is shown; approval renders the approval card inside the notice; completed hides the notice; an HTML-like reason stays text.
- [ ] **Step 2: Run** `node --test crew-ui/ticket-notice-ui.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** The pill uses `ticketStatus`. The notice has `role="status"` on its title only. `down` and `warn` use their token pairs; `quiet` is one muted line. "Ver flujo" opens Flujos with that run expanded. `retryFlowStep` refreshes both views at start, success and failure. Remove the reason, CI and approval blocks from `renderTaskGantt` and the "Estado incierto" row from `renderTicketPlacement`; keep "Obsoleta", "Fuera del worktree" and "Crear worktree" there. Preserve the approval draft, focus and selection as the page does today.
- [ ] **Step 4: Run** `node --test crew-ui/ticket-notice-ui.test.mjs crew-ui/approval-ui.test.mjs crew-ui/crew-ui.test.mjs crew-ui/ticket-worktree.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Say what stops a ticket and offer the next action`.

### Task 3: One-line stages

**Files:** Modify `crew-ui/index.html` (`renderTaskGantt`, Gantt CSS). Test `crew-ui/ticket-notice-ui.test.mjs`.

**Interfaces:** Produces `stageRows(item) -> [{name, status, sessionId, attempts, outside}]`, shared by the line and `flowGantt`.

- [ ] **Step 1: Write the failing tests.** Cover: five stages in template order; accessible text such as "Publicación, Bloqueado, etapa actual"; a linked stage is an anchor to `#ticket=DEMO-1&session=<id>`; an unlinked one is not an anchor; the toggle has `aria-expanded` and "Ver cronología"; an expanded timeline stays open after rendering again; a ticket without a flow has no line.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.** Use an ordered list. Marks: ✓ completed, ! blocked or rejected, ● current, ○ pending; each is `aria-hidden` and paired with text. Attempts show as `×N`. The expanded panel holds the full `flowGantt` with its legend, executions outside the flow and board sync; a board sync error also shows as a compact row while collapsed. At 851-1100 px the line may wrap or scroll inside itself, never the page.
- [ ] **Step 4: Run** `node --test crew-ui/ticket-notice-ui.test.mjs crew-ui/crew-ui.test.mjs crew-ui/progress.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Show ticket stages in one line`.

### Task 4: Ticket menu

**Files:** Modify `crew-ui/index.html` (header markup and CSS, `renderSessionControls`, `renderHandoff`, `noteState`, `renderUsage`, `renderInstructions`). Test `crew-ui/task-controls.test.mjs`, `crew-ui/ticket-notice-ui.test.mjs`.

- [ ] **Step 1: Write the failing tests.** Cover: a flow-owned ticket hides the stage selector and the menu contains the lock text; an unlocked ticket keeps the selector visible; Iniciar, stop or continue, and "Verificar merge y cerrar" are outside the menu; note, archive or restore, last delivery, Dagu details, tokens and Crew instructions are inside; a note that failed to save shows "Nota sin guardar" outside the menu.
- [ ] **Step 2: Run** both files. Expected: the new tests FAIL.
- [ ] **Step 3: Implement** `<details id="ticket-menu">` with the summary labelled "Más opciones del ticket". It opens as a floating panel, 360 px wide and at most the viewport less 32 px, scrolls inside, closes on Escape or an outside click, and returns focus to the summary. Rendering does not close it. Pull requests and the review result share one compact row in the header. The generic lead text disappears when a ticket is selected; the title adds the board item title only if the page already has it. `#task-chat` stays in the header until Delivery 3.
- [ ] **Step 4: Run** `node --test crew-ui/task-controls.test.mjs crew-ui/ticket-notice-ui.test.mjs crew-ui/review-queue-ui.test.mjs crew-ui/session-controls.test.mjs crew-ui/crew-ui.test.mjs crew-ui/operator-chat.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Move secondary ticket details into one menu`.

### Task 5: Opening, reading and leaving a conversation

**Files:** Modify `crew-ui/index.html` (`saveSelection`, `closeThread`, `threadPane.onkeydown`, `renderNative`, `nativeJump`, the `#live` label). Create `crew-ui/conversation-navigation.test.mjs`.

- [ ] **Step 1: Write the failing tests.** Cover: opening from the list pushes one entry and Volver goes back over it, leaving no duplicate; Volver from a directly opened link replaces the entry and shows the list; Escape does nothing while the supervisor draft has text and closes otherwise; with the reader above the end, two new messages show "2 mensajes nuevos ↓", one shows "1 mensaje nuevo ↓", none shows "↓ Último mensaje"; following moves only within 120 px of the end.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement.** Mark pushed entries in `history.state` and keep that mark when other code replaces state. "Volver" becomes "← Conversaciones"; opening focuses the conversation heading (`tabindex="-1"`). "En vivo" becomes "Seguir mensajes nuevos". `#native-status` is a polite live region updated only when its text changes; messages are not announced.
- [ ] **Step 4: Run** `node --test crew-ui/conversation-navigation.test.mjs crew-ui/crew-ui.test.mjs crew-ui/session-read.test.mjs crew-ui/conversation-messages.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Make conversation navigation predictable`.

### Task 6: Verify and document

- [ ] **Step 1: Document** the notice, stage line, menu and label changes in `CHANGELOG.md`.
- [ ] **Step 2: Run** `node --test`. Expected: no failure absent from the `87bd450` baseline.
- [ ] **Step 3: Controller only.** Capture all samples at the three sizes. Check the height goals, visible approval, keyboard order and no horizontal page scroll.
- [ ] **Step 4: Commit** `Document the ticket attention view`.
