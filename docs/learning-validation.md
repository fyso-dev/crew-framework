# Learning validation plan

Scope the change to local planned queues and the evidence used for lesson reuse. Preserve authorization, turn limits, separate review and the original task history. The production rollout decision belongs to the operator.

## TODO and acceptance criteria

- [x] Reproduce both false positives on the merged baseline.
- [x] Quarantine the exact source of a rejected reuse. A later process, a precomputed plan and recall must exclude it even after observation rotation. Keep unrelated lessons usable. Check bad evidence, repeated reads and restart recovery.
- [x] Require explicit, current human observations. Missing, partial and stale coverage leave intervention time and autonomy unknown. An explicit empty list with complete coverage represents measured zero. Verify both report commands.
- [x] Separate specialist selection from diagnostic value. Repeat the paired comparison with equally capable workers, existing drafts and new files. Count correct products, checks, retries, time and handoffs. Keep training outside the evaluation.
- [x] Verify the installed entry point and full suite. Compare local and published Git trees at each advance.
- [x] Exercise the observation protocol and paired trial offline. Keep assignments hidden until the last assessment.
- [ ] Evaluate a live provider only with a configured account, isolated cases, blinded grading and complete human timing. Leave the benefit unknown if any of these are unavailable.

## Baseline

At [285fcaa](https://github.com/fyso-dev/crew-framework/commit/285fcaa0db3ccb76cd891a34b307c6f4d34f9755), a synthetic task earned a correction. A second task reused it, delivered uppercase text and received an independent rejection against its exact proof. A third plan still selected the same source. It also did so after removal of the measurements file.

In a separate control with two correct products, the operator declared complete coverage but omitted the interventions array. The pilot recorded zero seconds of help, two strictly autonomous results and a verified status. No observation justified those numbers.

## Validation results

| Check | Observed result |
| --- | --- |
| [Rejected reuse](../tests/queue-quarantine.test.mjs) | The installed command excluded the source before and after rotating measurements. A pending rejection hid it from recall and prevented a preselected worker from using it between steps. Only the linked lesson was excluded. A rejection submitted during a subsequent review in the same queue also survived the later delivery without extending timing coverage. |
| [Human time](../tests/queue-pilot.test.mjs) | With the array omitted, the installed pilot was incomplete and reported null for strict autonomy and human time. Explicit complete coverage with an empty array verified both deliveries at zero seconds. |
| [Controlled comparison](../tests/fixtures/compare-learning.mjs) | Source and installed CLI each produced 120/120 exact files and 60/60 same-invocation handoffs. Each run recorded 33 retries, 30 diagnostics and 183 total checks, excluding training. |
| [Paired observation](../tests/paired-pilot.test.mjs) | The observer supplied an explicit zero and an 11-second intervention. A stale reply, missing array and partial observation each yielded null. Both held-out inputs ran in opposite arm orders. |

The sum of measured execution times for the 60 evaluation pairs was 37.236 s from source and 46.129 s through the installed CLI on Node 22.24.0. These single runs had different machine load. They establish reproducibility of decisions and counts only. The controlled provider needed no human help. See the [policy breakdown](self-management.md#compare-learning-policies).

The live attempt stopped during training with `model-error` before any check or review. The local Codex client could not initialize on a read-only filesystem. There were zero evaluated live pairs. Human time, token savings, quality and cost with a live provider remain unknown.

## Reproduce

From an initialized checkout on Node 22 or later, run the full suite and use a disposable directory for the package.

```sh
set -eu
node crew.mjs run tests node --test
node crew.mjs run compare-learning node tests/fixtures/compare-learning.mjs
stage=$(mktemp -d)
archive=$(npm pack --offline --silent --ignore-scripts --pack-destination "$stage")
npm install --offline --ignore-scripts --no-audit --no-fund --prefix "$stage/install" "$stage/$archive"
node crew.mjs run compare-installed node tests/fixtures/compare-learning.mjs "$stage/install/node_modules/.bin/crew"
node crew.mjs run paired-fixture node tests/fixtures/paired-pilot.mjs
```

Use the [paired trial procedure](self-management.md#paired-provider-trial) only with an explicitly chosen, available model. Predeclare acceptable quality and human time per start. Compare like-for-like cases with complete timing and independent grades, including failed starts. Stop on incorrect delivery, duplicate effects or a scope violation. Keep existing defaults until a measured benefit holds on independent cases. The operator can set `reuse.mode` to `off` and explicitly revoke an individual source.
