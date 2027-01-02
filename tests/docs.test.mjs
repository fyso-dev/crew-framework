import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(join(root, file), 'utf8')
const posix = file => file.split(sep).join('/')
const find = patterns => globSync(patterns, { cwd: root }).map(posix).sort()

// Lines that an agent writes in its answer, matched by Crew. They are not environment variables.
const markers = new Set(['CREW_ACTION', 'CREW_APPROVAL_GRANT', 'CREW_APPROVAL_REQUEST', 'CREW_BASE', 'CREW_CASE', 'CREW_EVIDENCE',
  'CREW_NO_CHANGE_NEEDED', 'CREW_PLAN_BEGIN','CREW_PLAN_END', 'CREW_PLAN_READY', 'CREW_RESULT', 'CREW_SMALL_FIX', 'CREW_WAIT_CI'])

test('every guide is reachable from the documentation index', () => {
  const seen = new Set(['docs/INDEX.md'])
  for (const file of seen) {
    for (const [, target] of read(file).matchAll(/\]\(([^)\s#]+\.md)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/i.test(target)) continue
      const path = resolve(root, dirname(file), target)
      const next = posix(path.slice(resolve(root).length + 1))
      // Only links between guides count: the package does not carry the way back from elsewhere.
      if (/^docs\/[^/]+\.md$/.test(next) && existsSync(path) && statSync(path).isFile()) seen.add(next)
    }
  }
  assert.deepEqual(find('docs/*.md').filter(file => !seen.has(file)), [], 'guides not linked from docs/INDEX.md')
})

test('every CREW_* variable in shipped code is documented', () => {
  const code = find(['crew.mjs', 'debug.mjs', 'core/**/*.{js,mjs,cjs}', 'factory/{bin,src}/**/*.{js,mjs,cjs}',
    'factory/scripts/audit-prs.mjs', 'crew-ui/**/*.{js,mjs,cjs,py}', 'tools/**/*.{js,mjs,cjs}', 'tools/github-project/board-clean',
    'skills/**/*.{js,mjs,cjs,py,sh}', 'templates/**/*.{js,mjs,cjs,py,sh}'])
    .filter(file => !/\.test\.[^/]+$|(^|\/)(node_modules|vendor)\//.test(file))
  const documented = read('docs/environment.md').match(/CREW_[A-Z0-9_]+\*?/g) ?? []
  const names = new Set(documented.filter(name => !name.endsWith('*')))
  const families = documented.filter(name => name.endsWith('_*')).map(name => name.slice(0, -1))
  const missing = new Map()
  for (const file of code) {
    for (const [name] of read(file).matchAll(/CREW_[A-Z0-9_]+/g)) {
      // A trailing underscore is a prefix built or matched at run time.
      if (name.endsWith('_') || markers.has(name) || names.has(name) || families.some(prefix => name.startsWith(prefix))) continue
      missing.set(name, file)
    }
  }
  assert.deepEqual([...missing].map(([name, file]) => `${name} (${file})`), [], 'document these in docs/environment.md')
})
