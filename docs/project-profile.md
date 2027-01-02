# Portable project profiles (v1)

A Crew project profile describes reusable project declarations independently of a
checkout. It is a **proposal**, not authority to run a command, access a repository
or change a workflow. Store it as a reviewed private artifact or alongside project
configuration in a trusted private repository; it does not have to live in a
source repository. Runtime state remains on the installation.

## Transfer

On the source installation, from the initialized project root:

```sh
umask 077
crew profile export > /private/transfer/project.json
```

On the destination, from an existing directory (it need not be initialized):

```sh
crew profile preview /private/transfer/project.json --bindings /private/transfer/bindings.json
crew profile stage /private/transfer/project.json --bindings /private/transfer/bindings.json --out /private/transfer/review
```

Use `crew profile --state-root /path/to/project preview ...` if the project root
differs from the invocation directory. Paths in the local binding JSON are relative
to the destination project root. For example:

```json
{"example/app":"worktrees/app","example/service":null}
```

A missing binding keeps the portable relative default, with `null` meaning no
local checkout. Bindings are optional, and a directory being present does **not**
verify its Git identity, remote, branch, commit or access rights. Verify those
locally before use. Export is deterministic for unchanged declarations. Review
the profile for sensitive project information before moving or sharing it.

## Contract

- Envelope: `version: 1`, exact `framework` version, `configuration` native JSON
  documents, `resources` named Markdown documents, `omissions` fixed labels.
  Different versions fail closed; update Crew or explicitly migrate the format.
- Configuration: selected project metadata, repository names/base/relative paths,
  native workflow and flow descriptions, and Factory task policies including
  scoped files/checks; named root Markdown purpose, roles, skills and Factory
  prompts. Supported existing Crew contracts validate declarations without
  executing tasks. Partial profiles are allowed apart from required project config.
- Excluded: history, logs, caches, queue and run evidence, credentials, tracker
  state, local automation/commands and authorization, ticket overrides, plan
  approval (`planApproval`), generated
  tools and local unsupported settings. Unsupported resources are omitted with
  a label. Nested role/skill bundles and arbitrary attachments are not supported.
  Local workflow authority and credential fields are excluded or rejected.
- Security: recognizable credentials, secret-file references and machine-specific
  paths fail closed, including common Markdown/HTML path delimiters, Unix and
  Windows roots, home-directory references, traversal and common encoded forms.
  Relative paths and ordinary network links remain supported. The scanner checks
  a normalized copy and does not rewrite declarations. This is a conservative
  filter, not proof that free-form prose is secret-free or that arbitrary encoded
  data is safe. Review even apparently safe prompts, role directives and check
  commands as untrusted data. No commands from imported configuration are executed,
  no network is contacted, no access is granted, and there is no `apply` operation.
- Preview: reports proposed files as `new`, `same` or `conflict`, missing role
  resources, local repository directory status and omissions. It does not expose
  existing local configuration contents.
- Stage: requires a new directory outside `.crew` and creates only
  `*.json.proposed`, `*.md.proposed` and `REVIEW.json.proposed` with restrictive modes.
  Resource folders also end in `.proposed` (for example
  `agents.proposed/developer.md.proposed`). Neither the folder nor the file
  extension matches native Crew discovery, even if the staging root is moved
  to `.crew`. To reconcile a file, explicitly choose the native destination
  and rename it after review.
  No active file is replaced. A conflict is staged for review, not resolved.
  Review and deliberately reconcile against native Crew config, preserving local
  policy, credentials and project identity. Recheck the resulting native project
  before scheduling. Complete execution parity is not claimed by the portable subset.

## Downstream integration

A host can invoke the pinned Crew CLI and consume its JSON output. Treat the
profile as user-owned configuration, separate from generated framework files,
local bindings and runtime state. A profile may be versioned in a project or
distributed separately. A host should not widen the caller's rights: preview
read-only, stage in an inert location, and require its own authorized policy
review before any future adoption. Do not import credentials, approvals,
execution evidence or lease state.

Acceptance for a host integration: two fresh projects at different roots;
equivalent portable declarations after deliberate reconciliation; distinct local
bindings and authority; conflict and format/version mismatch detection; no
remote/network execution during import; no overwriting owner-managed state.
