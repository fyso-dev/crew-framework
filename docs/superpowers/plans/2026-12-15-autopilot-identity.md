# Autopilot Identity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Log code-written orchestration notices under agent `autopilot` and show them in the dashboard as "Piloto automático" with a gray gear icon, distinct from the supervisor.

**Architecture:** Identity is fixed at the source (the session log line's agent field), so the UI only maps a known ID to a label and icon. No content, privacy, sandbox or sequence changes.

**Tech Stack:** Node.js 22 ESM, `node --test`, vanilla DOM in `crew-ui/index.html`.

**Spec:** `docs/superpowers/specs/2026-12-15-autopilot-identity-design.md`

## Global Constraints

- Agent ID is exactly `autopilot`; UI label is exactly `Piloto automático`.
- Supervisor turns in `delegate.mjs` still run with `CREW_AGENT=supervisor` (inbox delivery depends on it). Only `say` calls for the delegation notice and blockers change identity.
- No new message text; existing Spanish strings stay byte-identical.
- Run every check through `node crew.mjs run tests node --test`; commit through `node crew.mjs run commit git commit -m '<msg>' -- <paths>` with `CREW_SESSION`, `CREW_AGENT`, `CREW_MODEL` set. No push.

## Review Focus

- A blocker posted before any supervisor message (selection fails): the ticket must still render with the gear row, not crash or disappear. Test in Task 3.
- Old logs where the notice is signed `supervisor` must render exactly as today. Test in Task 3.
- Evolve run without `--supervise` must still log nothing. Covered by existing `tests/supervisor.test.mjs`; keep it green in Task 2.
- `autopilot` must not get a hash-derived mascot anywhere (avatars, mascot stacks, agent chips). Covered by routing all of them through `mascot()` in Task 4.
- Accessible label: gear SVG keeps `role="img"` and `aria-label="Piloto automático"`. Test in Task 4.

---

### Task 1: delegate.mjs signs its notices as autopilot

**Files:**
- Modify: `tools/delegate.mjs` (`say` helper ~line 90, calls at ~166 and ~188)
- Test: `tests/delegate.test.mjs` (assertion ~line 117, plus blocker test)

**Interfaces:**
- Produces: session log lines `…  autopilot  say  …` for the delegation notice and the phase blocker.

- [ ] **Step 1: Update tests.** In the happy-path test change the expected line to `` `${session}  autopilot  say  MODEL ${model} MESSAGE Delegué la verificación independiente a invoice-qa con acceso de solo lectura.` ``. Assert the closing update line still has agent `supervisor` and the report line has agent `invoice-qa`. In a failing-selection test assert the log contains `autopilot  say` with `La delegación se detuvo antes de iniciar la revisión.` and no `supervisor  say` line.
- [ ] **Step 2: Run** `node crew.mjs run tests node --test tests/delegate.test.mjs` — expected FAIL on the agent field.
- [ ] **Step 3: Implement.** Add `const autopilot = 'autopilot'`; call `say(autopilot, …)` for the notice and in the `catch` blocker. Keep `say(supervisor, update)` and `turn(supervisor, …)` unchanged. Check what `MODEL` the say line records for autopilot and keep the test consistent with it (the env helper sets `CREW_MODEL` to the delegation model).
- [ ] **Step 4: Run** the same command — expected PASS.
- [ ] **Step 5: Commit** `tools/delegate.mjs tests/delegate.test.mjs` — "Sign delegation notices and blockers as autopilot".

### Task 2: evolve stop line signed as autopilot

**Files:**
- Modify: `debug.mjs` (`stop()` inside `evolve`, ~line 231)
- Test: `tests/supervisor.test.mjs`

- [ ] **Step 1: Add test** `supervised stop is logged by autopilot`: run a supervised fixture with `CREW_AGENT=tester`, read the session log, assert one line matches `/  autopilot  evolve  Evolution supervisor stopped: complete \(1 turn\)\./` and none has `tester  evolve`.
- [ ] **Step 2: Run** `node crew.mjs run tests node --test tests/supervisor.test.mjs` — expected FAIL.
- [ ] **Step 3: Implement.** In `stop()` replace `agent` with `'autopilot'` in the appended line only. Stdout message unchanged.
- [ ] **Step 4: Run** same — PASS, including existing stop-reason tests.
- [ ] **Step 5: Commit** `debug.mjs tests/supervisor.test.mjs` — "Log supervised evolve stops as autopilot".

### Task 3: conversations treat autopilot as a system event

**Files:**
- Modify: `crew-ui/conversations.mjs` (export + grouping loop ~lines 105–125)
- Test: `crew-ui/crew-ui.test.mjs`

**Interfaces:**
- Produces: `export const isAutopilot = agent => agent === 'autopilot'`; groups whose anchor is autopilot carry `system: true`.

- [ ] **Step 1: Write tests** for `conversationView`:
  1. Events: autopilot notice, worker report, supervisor update (same session). Expect the autopilot record to be its own group with `system === true`, placed chronologically, and the worker report as a reply of the supervisor context as today; `supervised === true`.
  2. Events: autopilot blocker only (no supervisor). Expect one group, `system === true`, `supervised === false`.
  3. Legacy: notice signed `supervisor`. Expect output identical to current behavior (no `system` key).
- [ ] **Step 2: Run** `node crew.mjs run tests node --test crew-ui/crew-ui.test.mjs` — FAIL.
- [ ] **Step 3: Implement.** In the loop, an autopilot record always becomes `{anchor, replies:[], system:true}` and never becomes a supervisor context or a reply.
- [ ] **Step 4: Run** same — PASS.
- [ ] **Step 5: Commit** `crew-ui/conversations.mjs crew-ui/crew-ui.test.mjs` — "Show autopilot records as system events".

### Task 4: dashboard label and gear icon

**Files:**
- Modify: `crew-ui/index.html` (`projectRoles` ~line 500, `mascot()` ~line 537, supervisor chat filter ~line 676, group rendering)
- Test: `crew-ui/crew-ui.test.mjs` (or the existing HTML/DOM test harness used there)

- [ ] **Step 1: Write tests.** `roleLabel('autopilot') === 'Piloto automático'`; `mascot('autopilot')` returns an `svg` with `role="img"`, `aria-label="Piloto automático"`, fill `#A8ADB4` family (gray), and no face group (no white `rect` eyes). Follow how existing tests load `index.html` functions; if none, extract `roleLabel` checks via a string assertion on `projectRoles` and the gear branch.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement.** Add `['autopilot','Piloto automático']` to `projectRoles`. At the top of `mascot()`, when `label === 'autopilot'` return a gray gear SVG (same viewBox/size API, no face). In the supervisor chat, include `isAutopilot` messages of the selected session, rendered as a compact muted system row (gear + text), not a chat bubble. Render `group.system` timeline groups the same compact way.
- [ ] **Step 4: Run** full suite `node crew.mjs run tests node --test` — PASS. Start `node crew.mjs ui` against a state root containing one delegated ticket and confirm visually: gear row "Piloto automático", purple supervisor, worker mascot.
- [ ] **Step 5: Docs + commit.** Add one sentence to `README.md` (coordinate section) and `core/delegation.md` (Supervised local review): code-written notices and blockers are signed by `autopilot`, shown as "Piloto automático". Commit `crew-ui/index.html crew-ui/crew-ui.test.mjs README.md core/delegation.md` — "Show the autopilot as Piloto automático with a gear icon".
