# Unreleased changes

One file per pull request. Do not edit `CHANGELOG.md`: every pull request that adds a line there makes the others conflict.

- Name it `changes/<slug>.md`, in lower case, with a slug no other pull request would pick, such as your branch name (`fix/login-retry` gives `fix-login-retry.md`). No numbers to reserve and no index to update.
- Write one or more `- ` bullets. Indent continuation lines; no headings.
- Write links relative to the repository root, as they will read in `CHANGELOG.md`: `[flows](docs/flows.md)`, not `../docs/flows.md`.

Example, `changes/login-retry.md`:

```md
- A failed login is retried once before the flow is blocked. See [flows](docs/flows.md).
```

## Commands

Run these from the repository root.

- `node tools/changelog.mjs check` validates the files; the test suite does the same.
- `node tools/changelog.mjs show` prints the Unreleased section as it would read, without writing.
- `node tools/changelog.mjs release X.Y.Z`, as part of the release commit, renames `## Unreleased` to `## X.Y.Z`, adds these entries at its top in file name order and removes the files. Without a version they go under `## Unreleased`.
