# Continuous integration

`ci.yml` runs the Node.js suite for pull requests and pushes to main. It verifies the pinned Dagu release archive before enabling the native workflow tests.

`factory-tests.yml` runs the Factory suite, builds its standalone package and validates the historical eval cases without inference.

`learning-lab.yml` runs the exact PR base and head offline on relevant changes. Separate two-runner rehearsals exercise the historical pair, a single controlled recovery and the same-engine lesson pair with scripted Chat Completions replies and no secret. Each report links HTML, Markdown, receipts and acceptance tests for the exercise, run, attempt and head.

`groq-lab.yml` requires a manual first dispatch on a reviewed main SHA, a choice of `pair`, `recovery` or `learning`, confirmation of the Free plan, available quota and reconciled history. Learning also requires a registered pair number and a recent declaration covering both arms. Only the provider step receives the key. Factory runs on a different runner. See the [pilot guide](../../factory/evals/lab/README.md#piloto-manual-con-groq).

`workers-ai.yml` checks the [standby provider](../../factory/evals/lab/standby/README.md) on a reviewed main SHA by manual dispatch. Catalog mode is read-only. A single optional connectivity request requires a separate dated Free quota confirmation.

`factory-llmlint.yml` loads Factory audit rules from the pull request base and prepares the Factory diff without inference.
