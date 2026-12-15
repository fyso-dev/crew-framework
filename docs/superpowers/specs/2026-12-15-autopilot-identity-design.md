# Autopilot identity: separate deterministic orchestration from the supervisor

Status: approved by the operator on 2026-12-15 (small change).

## Intent

"Supervisor" currently names three different things: the `crew evolve --supervise` loop, the deterministic sequence in `tools/delegate.mjs`, and the conversational `supervisor` role. The dashboard shows the script's notices with the supervisor's identity and mascot, so the operator cannot tell code decisions from model decisions. Give the deterministic process its own identity and a distinct look.

## Goals

- Messages written by code (not by a model) are logged under the agent ID `autopilot`.
- The dashboard labels `autopilot` as "Piloto automático" and draws it with a gray gear icon without a face, distinct from every agent mascot.
- The supervisor keeps its purple squircle mascot and signs only model-written text.

## Non-goals

- Turning the supervisor into a persistent conversation or exposing the team as tools (separate future design).
- Renaming the `--supervise` CLI flag or the `supervisor` role.

## Anti-goals

- Any change to what is public versus private: no new message content, no prompts or selection JSON in the chat.
- Changing permissions, sandboxing, or the delegation sequence.

## Scope

- `tools/delegate.mjs`: the delegation notice (`Delegué la verificación independiente a …`) and the per-phase blocker messages use `CREW_AGENT=autopilot`. The supervisor's closing update stays `supervisor`. The supervisor turns themselves still run as `supervisor` so the private inbox delivery is unchanged.
- `debug.mjs` evolve `stop()`: the `Evolution supervisor stopped: …` session log line uses agent `autopilot` instead of the caller's `CREW_AGENT`.
- `crew-ui/index.html`: `projectRoles` maps `autopilot` to `Piloto automático`; `mascot()` renders a gear glyph (gray, no face) for `autopilot`, with the accessible label "Piloto automático".
- `crew-ui/conversations.mjs`: `autopilot` events in a supervised ticket stay in that ticket's timeline and render as system events, not as a separate agent thread.
- Docs (`README.md`, `core/delegation.md`) mention that code-written notices are signed by `autopilot`.
- Tests updated or added for each of the above.

## Approaches

1. **Separate agent identity in the log + UI label/icon (chosen).** Fixes the root cause: the log says who acted. Small and testable.
2. **UI-only heuristic** (detect fixed Spanish notice strings under `supervisor`). Rejected: brittle, wrong for the evolve stop line, and leaves the log misleading.
3. **Rename the supervisor instead.** Rejected: the supervisor is the agent the operator talks to; the code is what needs a new name.

## Left to the builder

Exact gear SVG path, its size alignment with mascots, and test fixture details.
