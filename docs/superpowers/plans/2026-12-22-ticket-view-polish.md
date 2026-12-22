# Ticket View Polish (Delivery 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give the Crew dashboard one coherent status per ticket and a consistent type, control and message style.

**Architecture:** Status rules move to a pure module, `crew-ui/ticket-status.mjs`, inlined into the page the way `conversations.mjs` already is. Styles change in the `<style>` block of `crew-ui/index.html`, consolidating existing rules. A local preview server renders the real page with invented data, so states can be checked without touching live work.

**Tech Stack:** Vanilla HTML/CSS/JS, Node ES modules, `node:test`, `node:vm`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-22-ticket-view-redesign-design.md`. This plan covers "Ticket status" and "Delivery 1". The header pill, notice, stage line and menu belong to Delivery 2; "Requieren atención" belongs to Delivery 3.

## Global Constraints

- UI text is neutral Spanish, without voseo. Code, commits and docs are English.
- No framework, build step, new font, dark theme, endpoint or stored-data change.
- Consolidate the rules of each component touched. Add no override pass and no `!important`.
- Scope message changes to `#thread-pane`; `.bubble`, `.pill` and `.thread-row` are shared with other views.
- Minimum text size 12 px; counters may use 11 px. Text contrast at least 4.5:1.
- Never infer a status or cause from message text.
- Never hide a pending approval or an existing function.
- Work only in this worktree. Never send POST requests to the live dashboard on port 55126.
- Update tests that assert changed text or structure with the same intent; never remove them.
- Each commit stages only the task's files, goes through `node crew.mjs run commit git commit -m '<message>' -- <paths>`, and ends with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. A stage that blocked and later succeeded in the same session shows no "bloqueada" (Task 2).
2. Old timeline events without `sessionId` never match an execution without one (Task 2).
3. An unknown flow status is shown as recorded, in neutral, without failing (Task 2).
4. A live update does not collapse an assignment the person expanded (Task 4).
5. A short assignment is shown whole, without "Ver encargo completo" (Task 4).

## Files

| File | Responsibility |
|---|---|
| `crew-ui/ticket-status.mjs` (new) | Status and execution outcome rules; no DOM |
| `crew-ui/ticket-status.test.mjs` (new) | Rules above |
| `crew-ui/ticket-samples.mjs` (new) | Invented `/events` payloads by state |
| `crew-ui/preview.mjs` (new) | Read-only page server for those samples |
| `crew-ui/preview.test.mjs` (new) | Preview contract |
| `crew-ui/ui-style.test.mjs` (new) | Type size, contrast and color guards |
| `crew-ui/index.html`, `server.mjs`, `conversations.mjs` | Use the above |

---

### Task 1: Preview with invented data

**Files:**
- Create: `crew-ui/ticket-samples.mjs`, `crew-ui/preview.mjs`, `crew-ui/preview.test.mjs`
- Modify: `crew-ui/server.mjs:53` (export `template`), `crew-ui/INDEX.md`

**Interfaces:**
- Produces: `samples: Record<'running'|'blocked'|'blocked-no-reason'|'approval'|'waiting-ci'|'completed'|'no-flow', object>`, each a full `/events` payload whose ticket is `DEMO-1`; `startPreview({port = 0}) -> Promise<{url, close()}>`. Running `node crew-ui/preview.mjs` starts it on `CREW_PREVIEW_PORT` or 55190 and prints the URL. Page address: `/<sample>/#ticket=DEMO-1&session=<uuid>`.

- [ ] **Step 1: Write the failing tests** in `preview.test.mjs`

```js
test('serves every sample as a page and an events feed', async t => {
  const preview = await startPreview({port:0}); t.after(() => preview.close())
  for (const name of Object.keys(samples)) {
    const page = await fetch(preview.url + name + '/')
    assert.equal(page.status, 200)
    assert.match(await page.text(), /data-ui="etendo"/)
    assert.deepEqual(await (await fetch(preview.url + name + '/events')).json(), samples[name])
  }
})
test('refuses writes and unknown samples', async t => {
  const preview = await startPreview({port:0}); t.after(() => preview.close())
  assert.equal((await fetch(preview.url + 'blocked/flow-retry', {method:'POST'})).status, 403)
  assert.equal((await fetch(preview.url + 'missing/')).status, 404)
})
test('samples cover the states they are named after', () => {
  assert.equal(samples.blocked.flows[0].status, 'blocked')
  assert.equal(samples.blocked.flows[0].reason, 'CREW_RESULT: BLOCKED')
  assert.equal(samples['blocked-no-reason'].flows[0].reason, '')
  assert.equal(samples.approval.flows[0].status, 'approval')
  assert.equal(samples['waiting-ci'].flows[0].status, 'waiting-ci')
  assert.deepEqual(samples['no-flow'].flows, [])
})
```

- [ ] **Step 2: Run** `node --test crew-ui/preview.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement.** Take the payload shape from the `/events` response in `server.mjs` and the destructuring in `load()` in `index.html`. Every sample has five stages (Contexto, En desarrollo, En revisión, En QA, Publicación), a long assignment, consecutive messages from one agent, several tool calls and one failed call. All content is invented. Bind to `127.0.0.1` only. Render `template` with `data-ui="etendo"`; other GET paths return 404 and every non-GET returns 403.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Add a dashboard preview with sample ticket states`.
- [ ] **Step 6: Controller only.** Capture "before" images of all samples at 1600x1000, 1100x800 and 390x844.

### Task 2: One status per ticket

**Files:**
- Create: `crew-ui/ticket-status.mjs`, `crew-ui/ticket-status.test.mjs`
- Modify: `crew-ui/conversations.mjs:7-13`, `crew-ui/server.mjs:47-56`, `crew-ui/index.html` (sidebar ~3798-3833, `flowStates` 2699, `executionState` callers, CSS 97-108, 127, 155-156, 1057-1058)
- Test: also `crew-ui/crew-ui.test.mjs:289`, which slices from `flowStates`

**Interfaces:**
- Produces:
  - `flowStates` (moved from `index.html`)
  - `stageResult(timeline, sessionId) -> 'blocked' | 'rejected' | ''`: the latest `succeeded`, `blocked` or `rejected` event with that `sessionId` decides; `succeeded` or none returns `''`.
  - `executionState(step, result = '') -> [label, tone]`, still in `conversations.mjs`
  - `ticketStatus({flow, locks = [], queue, taskStatus, taskLabel, steps = []}) -> {code, label, tone, attention}`; tones are `down`, `warn`, `live`, `ok`, `''`

- [ ] **Step 1: Write the failing tests** in `ticket-status.test.mjs`

```js
const ev = (event, sessionId = 's1') => ({event, sessionId})
test('the latest decisive event of the same session is the stage result', () => {
  assert.equal(stageResult([ev('running'), ev('blocked')], 's1'), 'blocked')
  assert.equal(stageResult([ev('rejected'), ev('returned')], 's1'), 'rejected')
  assert.equal(stageResult([ev('blocked'), ev('succeeded')], 's1'), '')
  assert.equal(stageResult([ev('blocked', 's2')], 's1'), '')
  assert.equal(stageResult([{event:'blocked'}], undefined), '')
  assert.equal(stageResult(undefined, 's1'), '')
})
test('a finished process does not claim success', () => {
  assert.deepEqual(executionState({end:1}), ['Terminó', ''])
  assert.deepEqual(executionState({end:1}, 'blocked'), ['Terminó · Etapa bloqueada', 'down'])
  assert.deepEqual(executionState({end:1}, 'rejected'), ['Terminó · Etapa rechazada', 'down'])
  assert.deepEqual(executionState({end:1, failed:true}, 'blocked'), ['La ejecución falló', 'down'])
  assert.deepEqual(executionState({}), ['Estado sin confirmar', ''])
  assert.deepEqual(executionState({live:true}), ['En curso', 'live'])
})
test('what needs the person wins', () => {
  const lock = {state:'unknown'}, queue = {status:'waiting'}, live = [{live:true}]
  const code = input => ticketStatus(input).code
  assert.equal(code({flow:{status:'blocked'}, locks:[lock], queue, steps:live}), 'blocked')
  assert.equal(code({flow:{status:'approval'}, locks:[lock]}), 'approval')
  assert.equal(code({flow:{status:'running'}, locks:[lock], queue}), 'uncertain')
  assert.equal(code({flow:{status:'running'}, queue}), 'queue-waiting')
  assert.equal(code({flow:{status:'running'}, taskStatus:'blocked'}), 'running')
  assert.equal(code({taskStatus:'blocked', steps:live}), 'blocked')
  assert.equal(code({taskStatus:'qa', taskLabel:'En QA', steps:live}), 'running')
})
test('labels, tones and attention', () => {
  const of = status => ticketStatus({flow:{status}})
  assert.deepEqual(of('blocked'), {code:'blocked', label:'Bloqueado', tone:'down', attention:true})
  assert.deepEqual(of('approval'), {code:'approval', label:'Por aprobar', tone:'warn', attention:true})
  assert.deepEqual(of('waiting-ci'), {code:'waiting-ci', label:'Esperando CI', tone:'warn', attention:false})
  assert.deepEqual(of('running'), {code:'running', label:'En curso', tone:'live', attention:false})
  assert.deepEqual(of('completed'), {code:'completed', label:'Completado', tone:'ok', attention:false})
  assert.deepEqual(of('later'), {code:'later', label:'later', tone:'', attention:false})
  assert.deepEqual(ticketStatus({locks:[{state:'unknown'}]}), {code:'uncertain', label:'Estado incierto', tone:'warn', attention:true})
  assert.deepEqual(ticketStatus({queue:{status:'waiting'}}), {code:'queue-waiting', label:'Requiere intervención', tone:'warn', attention:true})
  assert.deepEqual(ticketStatus({taskStatus:'qa', taskLabel:'En QA'}), {code:'task', label:'En QA', tone:'', attention:false})
})
```

- [ ] **Step 2: Run** `node --test crew-ui/ticket-status.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement the module** and inline it in `server.mjs` with a `/*__TICKET_STATUS__*/` placeholder, before the conversations one. `starting`, `advancing` and `queued` are neutral. Without a flow, the order is task status `blocked` or `approval`, a live step, the last finished step (failed: `failed`, "La ejecución falló", `down`; otherwise `finished`, "Terminó", neutral), then the task label. Ignore steps rejected by `isConversationActivity`. A lock counts only with `state === 'unknown'`.
- [ ] **Step 4: Wire the page.**
  - Sidebar: dot, status text and tooltip come from `ticketStatus`. A ticket without a flow shows the status text only when `attention` is true.
  - Stage labels (`.status-line`) are neutral for every stage.
  - Pass `stageResult(flow.timeline, sessionId)` to every `executionState` call that knows its session: `thread.sessionId` or `step.conversationId`.
  - `.dot.live` and `.status-live` use the accent colors; `#connection` stays green.
  - On a current Gantt row the status pill uses the color of its `data-status`; selection keeps only the tint and side bar.
  - Point the `crew-ui.test.mjs` slice at the moved constant without weakening its assertions.
- [ ] **Step 5: Run** `node --test crew-ui/ticket-status.test.mjs crew-ui/crew-ui.test.mjs crew-ui/review-queue-ui.test.mjs crew-ui/progress.test.mjs crew-ui/strict-ui.test.mjs crew-ui/preview.test.mjs`. Expected: PASS.
- [ ] **Step 6: Commit** `Show one coherent status per ticket`.

### Task 3: Type, color and controls

**Files:**
- Create: `crew-ui/ui-style.test.mjs`
- Modify: `crew-ui/index.html` (CSS; class of the "Detener cola" button in `renderReviewQueue`)

**Interfaces:**
- Produces: button classes `pill soft` (primary), `pill line` (secondary), `pill ghost`, `pill danger`, each with optional `sm`.

- [ ] **Step 1: Write the failing tests.** Read the `<style>` block; resolve `--fy-*` tokens from the first `:root`.

```js
test('text is at least 12 px, except counters at 11 px', () => {
  // rules(css) yields {selector, body}; sizes(body) reads px values from font and font-size
  for (const {selector, body} of rules(css)) for (const size of sizes(body))
    if (size > 0) assert.ok(size >= 12 || (size === 11 && /count|\.more|\.step-chip \.n/.test(selector)), selector + ' ' + size)
})
test('text and status pairs reach AA contrast', () => {
  for (const [text, back] of [['mute','track'],['mute','bg'],['mute','surface'],['mute','accent-tint'],['body','track'],
    ['accent-hover','accent-soft'],['accent','surface'],['ok','ok-bg'],['warn','warn-bg'],['down','down-bg']])
    assert.ok(contrast(token(text), token(back)) >= 4.5, text + ' on ' + back)
})
test('placeholders and disabled fields keep readable text', () => {
  assert.doesNotMatch(css, /::placeholder\s*\{[^}]*opacity:\.\d/)
  assert.doesNotMatch(css, /:is\(input,select,textarea\):disabled\s*\{[^}]*opacity:\.\d/)
})
```

- [ ] **Step 2: Run** `node --test crew-ui/ui-style.test.mjs`. Expected: all three FAIL.
- [ ] **Step 3: Implement type and color.** `--fy-mute:#686772`. Ticket title 20/28 weight 600; section headings 15/20 weight 600; message text 14/22; controls and rows 13/20 weight 500; metadata 12/16 weight 400. Weight 700 only in `.brand`. Text on `--fy-accent-soft` uses `--fy-accent-hover`. Disabled fields use `--fy-mute` on `--fy-bg` at full opacity. `#flow-lock` draws its icon through `font-size:0`: keep it working.
- [ ] **Step 4: Implement shape and controls.** Spacing steps 4, 8, 12, 16, 24 in the ticket header, Gantt and conversation, with one 16 px inner margin. Radii: `r1` code and tags, `r2` buttons, selects and rows, `r4` panels, `pill` only non-button statuses and counters. Panels use a `--fy-line` border; shadows remain only on menus, dialogs and the floating "↓" button. Buttons are 32 px high, `sm` 28 px, 44 px under `@media(any-pointer:coarse)`; this includes `.thread-link` and `.thread-back`. "Detener cola" becomes `pill danger`: `--fy-down` text on a white bordered button.
- [ ] **Step 5: Use one disclosure marker,** the existing CSS chevron, for summaries in the ticket header, `#thread-pane`, `#feed`, `#operator-chat`, `#review-queue` and `#archived-sessions`. Hide the native marker there, including WebKit's.
- [ ] **Step 6: Run** `node --test crew-ui/ui-style.test.mjs crew-ui/human-actions-ui.test.mjs crew-ui/board-ui.test.mjs crew-ui/approval-ui.test.mjs crew-ui/review-queue-ui.test.mjs crew-ui/operator-chat.test.mjs`. Expected: PASS.
- [ ] **Step 7: Commit** `Unify dashboard type, colors and controls`.

### Task 4: Conversation messages

**Files:**
- Modify: `crew-ui/conversations.mjs`, `crew-ui/index.html` (`renderNative` ~4949, `renderEvent` ~6387, message and tool CSS)
- Test: `crew-ui/conversation-messages.test.mjs` (new)

**Interfaces:**
- Produces: `presentMessages(records) -> records` in `conversations.mjs`. Returns copies, leaving input unchanged. Adds `continued:true` to a message whose previous message has the same agent, ignoring `tool-batch` records between them, and `assignment:true` to the first record when it is a message from `Usuario` that is longer than 400 characters or six lines.

- [ ] **Step 1: Write the failing tests**

```js
const msg = (agent, text = 'x') => ({type:'message', agent, text}), tools = {type:'tool-batch', calls:[]}
const flags = list => presentMessages(list).map(r => [!!r.assignment, !!r.continued])
test('marks the author only when it changes', () => {
  assert.deepEqual(flags([msg('qa'), tools, msg('qa'), msg('Usuario'), msg('qa')]),
    [[false,false],[false,false],[false,true],[false,false],[false,false]])
})
test('only a long opening request is an assignment', () => {
  assert.deepEqual(flags([msg('Usuario', 'x'.repeat(401))]), [[true,false]])
  assert.deepEqual(flags([msg('Usuario', 'a\n'.repeat(7))]), [[true,false]])
  assert.deepEqual(flags([msg('Usuario', 'corto')]), [[false,false]])
  assert.deepEqual(flags([msg('qa'), msg('Usuario', 'x'.repeat(401))]), [[false,false],[false,false]])
})
test('leaves the source records untouched', () => {
  const list = [msg('qa'), msg('qa')]; presentMessages(list)
  assert.equal('continued' in list[1], false)
})
```

Also run `renderEvent` in `node:vm` with a fake DOM, as `review-queue-ui.test.mjs` does. Assert that an assignment starts with a button "Ver encargo completo" and `aria-expanded="false"`; that clicking shows the full text and "Ver menos"; and that rendering the same record again keeps it expanded.

- [ ] **Step 2: Run** `node --test crew-ui/conversation-messages.test.mjs`. Expected: FAIL, `presentMessages` is not exported.
- [ ] **Step 3: Implement.** Call it after `bundleTools(events)` in `renderNative`, not for the supervisor chat. A collapsed assignment shows `excerpt(plainText(text), 320)`; the expanded set is keyed by `recordKey(record)` and lives outside the nodes. A continued message omits mascot and name but keeps its time and left alignment.
- [ ] **Step 4: Style inside `#thread-pane`.** Agent message: no background, 760 px maximum, 24 px before a new author and 8 px before a continued message. User message: `--fy-accent-tint`, radius `r4`. Tool group: one 28 px row, 12 px, muted, no background; failed calls stay in `--fy-down`. Opened tool details remain readable in full.
- [ ] **Step 5: Run** `node --test crew-ui/conversation-messages.test.mjs crew-ui/crew-ui.test.mjs crew-ui/session-read.test.mjs crew-ui/ui-style.test.mjs`. Expected: PASS.
- [ ] **Step 6: Commit** `Make agent conversations easier to read`.

### Task 5: Verify and document

**Files:**
- Modify: `CHANGELOG.md` (Unreleased), `crew-ui/INDEX.md`

- [ ] **Step 1: Document** the status order, the preview command and the visible label changes.
- [ ] **Step 2: Run** `node --test`. Expected: no failure that is absent from the baseline taken at `87bd450`.
- [ ] **Step 3: Controller only.** Capture the "after" images at the three sizes and compare them with Task 1. Check that status colors agree across sidebar, Gantt and conversation; that approval cards are visible; that nothing is cut off; and that Tab reaches each control with a visible focus. Check Flujos and Seguimiento for side effects.
- [ ] **Step 4: Commit** `Document the ticket status rules and preview`.
- [ ] **Step 5: Stop.** Show the operator the comparison. Do not merge into the live checkout or start Delivery 2 without their approval.
