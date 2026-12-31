# Continuous integration

`ci.yml` runs the Node.js suite for pull requests and pushes to main. It verifies the pinned Dagu release archive before enabling the native workflow tests.

`factory-tests.yml` runs the Factory suite, builds its standalone package and validates the historical eval cases without inference.

`learning-lab.yml` runs one offline Factory pair on the exact PR base and head for relevant changes. Its summary links the standalone HTML report and a separate archive with the Markdown summary, receipts and acceptance tests for that run, attempt and head.

`factory-llmlint.yml` loads Factory audit rules from the pull request base and prepares the Factory diff without inference.
