import { linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// macOS inspects every new executable, one at a time, before its first run. One shared
// launcher per test file avoids that wait. It is read-only so that no test can replace it.
const directory = mkdtempSync(join(tmpdir(), 'crew-fake-cli-'))
const launcher = join(directory, 'launcher')
writeFileSync(launcher, '#!' + process.execPath + "\nrequire(process.argv[1] + '.cjs')\n", { mode: 0o500 })
process.on('exit', () => rmSync(directory, { recursive: true, force: true }))

export function writeFakeCli(path, code) {
  writeFileSync(path + '.cjs', code)
  rmSync(path, { force: true })
  linkSync(launcher, path)
}
