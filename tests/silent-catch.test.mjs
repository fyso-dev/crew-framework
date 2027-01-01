import assert from 'node:assert/strict'
import {readdir, readFile} from 'node:fs/promises'
import {join} from 'node:path'
import test from 'node:test'
import {fileURLToPath} from 'node:url'

// A textual check: a comment inside the catch breaks the match, so a reason is
// present, though only a reviewer can tell whether it is right.
const root = fileURLToPath(new URL('..', import.meta.url))
const handler = String.raw`\.catch\(\s*(?:async\s+)?(?:\(\s*\w*\s*\)|\w+)\s*=>\s*`
const empty = [
  /\bcatch\s*(?:\(\s*\w*\s*\)\s*)?\{\s*\}/g,
  new RegExp(handler + String.raw`\{\s*\}\s*\)`, 'g'),
]
// In the modules named by the issue a silent default needs a reason too.
const literal = new RegExp(handler + String.raw`(?:null|undefined|false|true|\d+|''|""|\[\s*\]|\(\s*\{[^()]*\}\s*\))\s*\)`, 'g')
const strict = ['crew-ui/server.mjs', 'crew-ui/operator.mjs', 'crew-ui/recovery.mjs']

const matches = (source, patterns) => patterns.flatMap(pattern => [...source.matchAll(pattern)]
  .map(match => source.slice(0, match.index).split('\n').length))

async function sources(dir, recursive = true) {
  const entries = await readdir(join(root, dir), {withFileTypes:true})
  return (await Promise.all(entries.map(entry => {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) return recursive && !['vendor', 'node_modules'].includes(entry.name) ? sources(path) : []
    return /\.[cm]?js$/.test(entry.name) && !/\.test\.[cm]?js$/.test(entry.name) ? [path] : []
  }))).flat()
}

test('the matcher rejects bare catches and accepts reasoned ones', () => {
  for (const bare of ['try { a() } catch {}', 'catch (error) {\n  }', 'a().catch(() => {})', 'a().catch(\n  error => {\n  })'])
    assert.equal(matches(bare, empty).length, 1, bare)
  for (const fine of ['catch { /* why */ }', 'catch {\n  // why\n}', 'a().catch(() => { /* why */ })', 'a().catch(fallback("x", null))'])
    assert.equal(matches(fine, [...empty, literal]).length, 0, fine)
  for (const silent of ['a().catch(() => null)', 'a().catch(() => [])', 'a().catch(() => ({enabled:false}))', "a().catch(() => '')"])
    assert.equal(matches(silent, [literal]).length, 1, silent)
  assert.equal(matches('a().catch(() => null /* why */)', [literal]).length, 0)
})

test('production modules have no silent catch without a reason', async () => {
  const files = ['crew.mjs', 'debug.mjs', ...(await Promise.all(
    ['core', 'crew-ui', 'tools', 'factory/src', 'factory/bin'].map(dir => sources(dir)))).flat()]
  for (const path of strict) assert.ok(files.includes(path), path)
  const found = []
  for (const path of files) {
    const source = await readFile(join(root, path), 'utf8')
    for (const line of matches(source, strict.includes(path) ? [...empty, literal] : empty)) found.push(`${path}:${line}`)
  }
  assert.deepEqual(found, [], 'call logOnce/fallback or explain inside the catch why the failure is expected')
})
