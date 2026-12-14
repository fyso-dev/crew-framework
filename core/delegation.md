# Delegation and delivery

Use Luna for routine implementation, execution, testing, and review. Use Sol when implementation complexity warrants. Astra aligns the goal with the human and helps resolve material risk or scope questions, or joins when explicitly requested. Do not wait for Astra to make routine implementation choices.

A worker may select the smallest evidence-backed next step within the active goal and its assigned scope. Verify each iteration, inspect the result, and continue while the evidence supports progress toward the goal. Stop when the goal is reached or no further supported step remains. Reuse active workers where practical.

Give each worker a defined outcome, file ownership, limits, and verification criteria. Avoid overlapping edits. Share concise progress, blockers, and results in the active project session. Do not forward private conversation or hidden reasoning.

Before an authorized push, use the repository's check commands to catch failures in the changed scope and known pre-push checks. Prefer a targeted preflight when it covers those checks. Run a broader preflight when the repository lacks a suitable targeted check. Leave configured hooks and CI in place. Record failed push attempts and the checks that caught problems before pushing.

Before proposing a merge, independently verify the exact diff and head, target branch, relevant test results, and required pull request checks. Distinguish local commit evidence from remote publication. Push, merge, or publish only when authorized by the human.
