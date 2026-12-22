# Ticket View Shell (Delivery 3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The sidebar puts tickets that need attention first, the operator panel always names its destination, and the ticket comes first on medium and small screens.

**Architecture:** A pure `groupTickets` function decides the sidebar groups. The existing ticket chat nodes move into the operator panel, keeping `chatPanel`, thread and draft logic. One disclosure mechanism turns the sidebar and operator into drawers by viewport width.

**Tech Stack:** Vanilla HTML/CSS/JS, `node:test`, `node:vm`. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-22-ticket-view-redesign-design.md`, section "Delivery 3". Requires Deliveries 1 and 2.

## Global Constraints

- UI text is neutral Spanish, without voseo. Code, commits and docs are English.
- No framework, build step, endpoint, permission or stored-data change.
- Consolidate the rules of each component touched. Add no override pass and no `!important`.
- Ticket, global and task-less threads keep separate messages and drafts. A message never goes to a destination other than the one shown.
- The supervisor question form stays inside the agent conversation.
- Saved widths and `#ticket&session` links keep working. No horizontal page scroll at any size.
- Work only in this worktree. Send only GET requests to port 55126.
- Update tests with the same intent; never remove them.
- Commit through `node crew.mjs run commit git commit -m '<message>' -- <paths>`, ending with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. Changing ticket while a draft is written keeps each draft with its own destination (Task 2).
2. A polling refresh does not move focus or reset scroll in the grouped sidebar (Task 1).
3. A selected ticket hidden by the filter is still visible in the sidebar (Task 1).
4. Resizing from phone to desktop with a drawer open leaves no overlay or trapped focus (Task 3).
5. The on-screen keyboard does not cover the operator message box on a phone (Task 3).

---

### Task 1: Sidebar by attention

**Files:** Modify `crew-ui/ticket-status.mjs`, `crew-ui/index.html` (sidebar markup, the `sessions.replaceChildren` block, `renderReviewQueue`, CSS), `crew-ui/ticket-samples.mjs`. Test `crew-ui/ticket-status.test.mjs`, `crew-ui/review-queue-ui.test.mjs`, `tests/distribution.test.mjs`.

**Interfaces, produced:** `groupTickets(keys, visible, statusOf, selected) -> {attention:string[], rest:string[]}`. `keys` is every known ticket in stable order, `visible` the filtered ones. `attention` holds every key whose status needs attention, regardless of the filter; `rest` holds the other visible keys plus `selected`. Both keep the order of `keys`; no key appears twice.

- [ ] **Step 1: Write the failing tests**

```js
test('attention ignores the filter and keeps the order', () => {
  const status = {a:{attention:false}, b:{attention:true}, c:{attention:false}, d:{attention:true}}
  const group = (visible, selected = '') => groupTickets(['a','b','c','d'], visible, key => status[key], selected)
  assert.deepEqual(group(['a','c']), {attention:['b','d'], rest:['a','c']})
  assert.deepEqual(group(['a','b']), {attention:['b','d'], rest:['a']})
  assert.deepEqual(group(['a'], 'c'), {attention:['b','d'], rest:['a','c']})
  assert.deepEqual(group([], 'b'), {attention:['b','d'], rest:[]})
})
```

Page-level tests: a blocked flow without recent events appears under "Requieren atención"; with seven such tickets five are shown plus "Ver todos (7)", the choice survives a refresh, and a selected sixth ticket is visible while collapsed; with none, the group is hidden; focus stays on the same ticket after a refresh.

- [ ] **Step 2: Run** `node --test crew-ui/ticket-status.test.mjs tests/distribution.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Include blocked flows in every mode, not only Etendo. "Requieren atención" is a labelled group above "Tus sesiones", with its total. Each row shows the ticket, its status in color and its stage on at most two lines; the status never clips at any sidebar width. Place the review queue with "Detener cola" in its own bordered block after both lists. Keep "Todas las sesiones", the filter and the archive controls with "Tus sesiones". Add samples with enough tickets to exercise "Ver todos".
- [ ] **Step 4: Run** `node --test crew-ui/ticket-status.test.mjs crew-ui/review-queue-ui.test.mjs crew-ui/task-groups.test.mjs crew-ui/session-controls.test.mjs crew-ui/crew-ui.test.mjs crew-ui/preview.test.mjs tests/distribution.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Put tickets that need attention first`.

### Task 2: One operator panel, explicit destination

**Files:** Modify `crew-ui/index.html` (operator markup and script ~5185-5900, `#task-chat`), `crew-ui/preview.mjs`, `crew-ui/ticket-samples.mjs`. Test `crew-ui/operator-chat.test.mjs`, `crew-ui/operator-thread.test.mjs`, `crew-ui/preview.test.mjs`.

**Interfaces, produced:** a destination control `#operator-destination` with values `task:<ticket>`, `global` or a task-less thread key; `setDestination(key)`; preview pages with `data-operator="1"` and canned read-only operator data with ticket, global and task-less threads.

- [ ] **Step 1: Write the failing tests.** Cover: opening a ticket selects `task:DEMO-1` and the label next to the message box reads "Para: Ticket DEMO-1"; choosing global reads "Para: Operador global"; drafts written in both survive switching between them and changing ticket; the submitted request carries the key shown when Enviar was pressed; with no ticket open and a task-less thread present, "Hilo sin tarea" is offered; a new message for a destination that is not shown marks that option as pending without switching.
- [ ] **Step 2: Run** `node --test crew-ui/operator-chat.test.mjs crew-ui/operator-thread.test.mjs crew-ui/preview.test.mjs`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Use a two-option segmented control, "Ticket" and "Global"; task-less threads appear in a select only when they exist and no ticket is open. Move the existing nodes instead of creating new ones. A person's choice of global stays until they open another ticket. The panel title is "Operador"; the model and YOLO mode go under "Detalles", still visible as "YOLO" beside the title. Remove `#task-chat` from the ticket header and delete its dead CSS. Without `data-operator`, nothing changes.
- [ ] **Step 4: Run** the files of Step 2 plus `node --test crew-ui/operator-turn.test.mjs crew-ui/operator-deadline.test.mjs crew-ui/operator.test.mjs crew-ui/operator-yolo.test.mjs crew-ui/crew-ui.test.mjs tests/distribution.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Name the operator destination in one panel`.

### Task 3: Medium and small screens

**Files:** Modify `crew-ui/index.html` (top bar, shell CSS and media queries, drawer script). Create `crew-ui/drawer-ui.test.mjs`.

**Interfaces, produced:** `#open-nav` ("Tickets") and `#open-operator` ("Operador") buttons in the top bar; `setDrawer('nav' | 'operator' | '')`.

- [ ] **Step 1: Write the failing tests.** Cover: only one drawer is open at a time; each button has `aria-expanded` and `aria-controls`; opening moves focus into the drawer; Escape, the backdrop and choosing a ticket close it, and focus returns to its button; Escape inside a drawer does not also close the conversation; crossing the breakpoint closes it; the operator button names pending activity as text, for example "Operador, 1 en curso".
- [ ] **Step 2: Run** `node --test crew-ui/drawer-ui.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** Above 1100 px: three columns. 851-1100 px: sidebar and content, operator as a right drawer up to 400 px. Up to 850 px: one column with both as drawers, the ticket first, and the stage line reduced to "5/5 Publicación" plus its toggle. A drawer has a backdrop, the rest of the page is `inert`, and its message box stays visible above the keyboard (`dvh`). Top bar controls that do not fit wrap or move into the menu, never off screen. Merge the existing 850, 920 and 1100 px rules instead of adding another set.
- [ ] **Step 4: Run** `node --test crew-ui/drawer-ui.test.mjs crew-ui/operator-chat.test.mjs crew-ui/crew-ui.test.mjs crew-ui/human-actions-ui.test.mjs crew-ui/ui-style.test.mjs tests/distribution.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `Put the ticket first on smaller screens`.

### Task 4: Verify and document

- [ ] **Step 1: Document** the sidebar groups, operator destination and drawers in `CHANGELOG.md` and `docs/operator-chat.md`.
- [ ] **Step 2: Run** `node --test`. Expected: no failure absent from the `87bd450` baseline.
- [ ] **Step 3: Controller only.** Capture all samples at the three sizes, with drawers open and closed. Check the height goals again and that the ticket and its status are in the first screen at 390 px.
- [ ] **Step 4: Commit** `Document the responsive ticket view`.
