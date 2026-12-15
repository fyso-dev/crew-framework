import { readlink, symlink, rename, realpath, unlink } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative } from 'node:path'
import { etendoWorkspace } from './entry.mjs'

const root = etendoWorkspace(import.meta.url)
const modules = join(root, '.crew/toolchain/node_modules')
const link = join(modules, '.bin/crew')
const target = join(root, 'bin/crew-ui/entry.mjs')
const original = join(modules, '@fyso-dev/crew-framework/crew.mjs')
const expected = fileURLToPath(new URL('./entry.mjs', import.meta.url))

if (await realpath(target) !== expected) throw Error('Unexpected Etendo Crew wrapper')
const current = await realpath(link)
if (current === await realpath(original)) {
  const tmp = link + '.' + process.pid
  await symlink(relative(dirname(link), target), tmp)
  try {
    await rename(tmp, link)
  } finally {
    await unlink(tmp).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
} else if (current !== expected) {
  throw Error('Unexpected Crew executable')
}
