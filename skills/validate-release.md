# Validate a release

Run the regression suite and pack the exact commit with `npm run package`. Check that the installed `crew status` reports that commit in `build`. Inspect the archive for local state. Install it in a clean prefix without contacting a registry. Run the installed CLI from two isolated working directories. Confirm separate identities, local history, version checks and a working contribution draft. A failed upgrade must leave the original pin and evidence intact.

## Optional checksum and inventory check

When the release specification already lists the expected artifacts, run this from the staged artifact directory. Pass each expected filename as an argument after the manifest path. Take those names from the specification independently of the manifest.

This example uses ASCII basenames starting with a letter or digit and containing only letters, digits, dots, underscores, and hyphens. The manifest uses LF line endings and conventional SHA-256 rows with 64 hex digits, a space, a mode marker (space for text or `*` for binary), and the filename. Hashes are checked against the staged bytes.

```sh
node --input-type=module - SHA256SUMS release.tar.gz release.zip <<'NODE'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'

const [manifest, ...files] = process.argv.slice(2)
const expected = new Set(files)
if (!files.length || expected.size !== files.length ||
    files.some(file => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file))) {
  throw new Error('Supply a nonempty list of distinct artifact basenames')
}

const rows = readFileSync(manifest, 'utf8').replace(/\n$/, '').split('\n')
const entries = new Map()
for (const [index, row] of rows.entries()) {
  const match = /^([A-Fa-f0-9]{64}) [ *]([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(row)
  if (!match) throw new Error(`Malformed checksum row ${index + 1}`)
  const [, digest, file] = match
  if (!expected.has(file)) throw new Error(`Unexpected manifest entry: ${file}`)
  if (entries.has(file)) throw new Error(`Duplicate manifest entry: ${file}`)
  entries.set(file, digest.toLowerCase())
}

for (const file of expected) {
  if (!entries.has(file)) throw new Error(`Missing manifest entry: ${file}`)
}

for (const [file, digest] of entries) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  if (hash.digest('hex') !== digest) throw new Error(`Checksum mismatch: ${file}`)
}
console.log('Checksums and release inventory verified')
NODE
```

Require a zero exit status and retain the result for human release review.
