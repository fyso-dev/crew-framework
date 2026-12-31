# Continuous integration

`ci.yml` runs the Node.js suite for pull requests and pushes to main. It verifies the pinned Dagu release archive before enabling the native workflow tests.

`factory-tests.yml` runs the Factory suite, builds its standalone package and validates the historical eval cases without inference.

`factory-llmlint.yml` loads Factory audit rules from the pull request base and prepares the Factory diff without inference.
