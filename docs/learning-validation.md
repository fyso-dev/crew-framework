# Learning validation plan

Scope the change to local planned queues and the evidence used for lesson reuse. Preserve authorization, turn limits, separate review and the original task history. The production rollout decision belongs to the operator.

## TODO and acceptance criteria

- [x] Reproduce both false positives on the merged baseline.
- [ ] Quarantine the exact source of a rejected reuse. A later process, a precomputed plan and recall must exclude it even after observation rotation. Keep unrelated lessons usable. Check bad evidence, repeated reads and restart recovery.
- [ ] Require explicit, current human observations. Missing, partial and stale coverage leave intervention time and autonomy unknown. An explicit empty list with complete coverage represents measured zero. Verify both report commands.
- [ ] Separate specialist selection from diagnostic value. Repeat the paired comparison with equally capable workers, existing drafts and new files. Count correct products, checks, retries, time and handoffs. Keep training outside the evaluation.
- [ ] Verify the installed entry point and full suite. Check the final revision on GitHub.
- [ ] Evaluate a live provider only with a configured account, isolated cases, blinded grading and complete human timing. Leave the benefit unknown if any of these are unavailable.

## Baseline

At [285fcaa](https://github.com/fyso-dev/crew-framework/commit/285fcaa0db3ccb76cd891a34b307c6f4d34f9755), a synthetic task earned a correction. A second task reused it, delivered uppercase text and received an independent rejection against its exact proof. A third plan still selected the same source. It also did so after removal of the measurements file.

In a separate control with two correct products, the operator declared complete coverage but omitted the interventions array. The pilot recorded zero seconds of help, two strictly autonomous results and a verified status. No observation justified those numbers.
