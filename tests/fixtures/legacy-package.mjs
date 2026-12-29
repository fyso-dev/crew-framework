import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../../', import.meta.url))
const manifest = readFileSync(new URL('./legacy-package.json', import.meta.url), 'utf8')

export function legacyPackageFixture(root) {
  const folder = join(root, 'legacy-source')
  mkdirSync(folder)
  for (const entry of ['crew.mjs', 'debug.mjs', 'VERSION', 'core', 'crew-ui', 'skills', 'tools', 'templates', 'docs', 'CHANGELOG.md']) {
    cpSync(join(source, entry), join(folder, entry), {recursive: true})
  }
  writeFileSync(join(folder, 'package.json'), manifest)
  return folder
}
