# Imported roles

`crew roles import` turns role definitions from a JSON document into `.crew/agents/<name>.md` files. Another tool can keep a project's roles in step with its own list by running the same import again.

```sh
crew roles import <file.json|-> [--dry-run] [--state-root <path>]
```

`-` reads the document from standard input.

```json
{"version": 1, "source": "team-directory", "roles": [
  {"name": "developer", "description": "Implements tasks", "instructions": "Implement the task and report the evidence."}
]}
```

The document is the whole list for its `source`: a role it imported before and no longer lists is removed. An empty `roles` list removes them all.

## Result

The command prints JSON with `created`, `updated`, `unchanged` and `removed` role names, and `conflicts`, each with a `name` and a `reason`.

| Exit | Meaning |
| --- | --- |
| 0 | Applied without conflicts. |
| 3 | There are conflicts. Every other change was applied. |
| 1 | Refused. The reason is on standard error. |

`--dry-run` reports the same result and writes nothing.

## Ownership

`.crew/roles-imported.json` records, per source, each role's name and the SHA-256 of the file written. It is private and ignored by git. A role file is replaced or removed only while its content matches that record. These are conflicts and stay untouched:

- a role file written by a person;
- a generated file that was edited;
- a role of another source;
- a removed role that a flow in `.crew/flows.json` uses, as a step agent or a completion role. A flow that names no completion roles uses `mejora-continua` and `token-saver`; `"after": []` uses none. If `flows.json` cannot be read, nothing is removed.

A generated file starts with a comment naming its source, followed by the description on one line and the instructions. A generated role that was deleted is created again while the source lists it. Without the record, for example in a fresh clone that has the role files, they count as written by a person.

## Refusals

The whole document is checked before anything is written. It is refused when:

- it has unknown or missing fields, or is not version 1;
- a name does not match `[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}`, or two names differ at most in letter case;
- a name is reserved: `supervisor`, `operator`, `owner`, `tool-maker`, `crew-steward`, `crew-improve` or one of the project's `stewardSessions`;
- it has more than 50 roles, more than 64 KiB of instructions in one role or more than 1 MiB in total;
- a description or instructions contain control characters other than newline and tab (convert `CRLF` line ends first);
- a file the import would read or replace is a symlink, a hard link or not a regular file.

Only one import runs at a time, and saving a flow waits its turn too: a second caller is refused and can try again. Files are written to a temporary name and renamed. An import that stops midway can run again, with the same document or a newer one.
