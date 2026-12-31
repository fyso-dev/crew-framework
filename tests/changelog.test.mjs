import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFragments, release, unreleased } from '../tools/changelog.mjs'

const source = fileURLToPath(new URL('../', import.meta.url))
const history = '# Changelog\n\n## Unreleased\n\n- Old entry.\n\n## 1.0.0\n\n- First.\n'

function project(t, fragments = {}, changelog = history) {
  const root = mkdtempSync(join(tmpdir(), 'crew-changelog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'changes'))
  mkdirSync(join(root, 'docs'))
  writeFileSync(join(root, 'docs/guide.md'), 'guide\n')
  writeFileSync(join(root, 'changes/README.md'), 'rule\n')
  writeFileSync(join(root, 'CHANGELOG.md'), changelog)
  for (const [name, text] of Object.entries(fragments)) writeFileSync(join(root, 'changes', name), text)
  return { root, read: () => readFileSync(join(root, 'CHANGELOG.md'), 'utf8'), left: () => readdirSync(join(root, 'changes')).sort() }
}

test('the changelog fragments of this repository are valid', () => {
  assert.deepEqual(readFragments(source).problems, [])
})

test('the Unreleased view orders fragments by file name and writes nothing', t => {
  const p = project(t, { 'b.md': '- B.\r\n  More B.\r\n', 'a.md': '\n- A [guide](docs/guide.md#part).\n- A2 [site](https://example.com) `[x](gone)`\n\n' })
  assert.equal(unreleased(p.root), '## Unreleased\n\n- A [guide](docs/guide.md#part).\n- A2 [site](https://example.com) `[x](gone)`\n- B.\n  More B.\n- Old entry.\n')
  assert.equal(p.read(), history)
  assert.deepEqual(p.left(), ['README.md', 'a.md', 'b.md'])
})

test('a release moves the fragments under its version once and removes them', t => {
  const p = project(t, { 'z.md': '- Z.\n', 'a.md': '- A.\n' })
  assert.equal(release(p.root, '1.1.0'), 2)
  const expected = '# Changelog\n\n## 1.1.0\n\n- A.\n- Z.\n- Old entry.\n\n## 1.0.0\n\n- First.\n'
  assert.equal(p.read(), expected)
  assert.deepEqual(p.left(), ['README.md'])
  assert.equal(release(p.root, '1.1.0'), 0)
  assert.equal(p.read(), expected)
})

test('a release creates the missing section and adds later fragments to it', t => {
  const p = project(t, { 'a.md': '- A.\n' }, '# Changelog\n\n## 1.0.0\n\n- First.\n')
  release(p.root)
  assert.equal(p.read(), '# Changelog\n\n## Unreleased\n\n- A.\n\n## 1.0.0\n\n- First.\n')
  release(p.root, '1.1.0')
  writeFileSync(join(p.root, 'changes/late.md'), '- Late.\n')
  release(p.root, '1.1.0')
  assert.equal(p.read(), '# Changelog\n\n## 1.1.0\n\n- Late.\n- A.\n\n## 1.0.0\n\n- First.\n')
})

test('without fragments nothing changes', t => {
  const p = project(t)
  assert.equal(release(p.root), 0)
  assert.equal(p.read(), history)
  assert.equal(unreleased(p.root), '## Unreleased\n\n- Old entry.\n')
  const released = project(t, {}, '# Changelog\n\n## 1.0.0\n\n- First.\n')
  release(released.root, '1.1.0')
  assert.equal(released.read(), '# Changelog\n\n## 1.0.0\n\n- First.\n')
  assert.equal(unreleased(released.root), '## Unreleased\n')
})

test('an invalid fragment or version stops the release before any change', t => {
  const cases = [
    ['empty.md', '\n', /bullets/],
    ['prose.md', 'Fixed it.\n', /bullets/],
    ['heading.md', '- A.\n## 9.9.9\n', /no headings/],
    ['Upper.md', '- A.\n', /lower case/],
    ['.hidden.md', '- A.\n', /lower case/],
    ['note.txt', '- A.\n', /<slug>\.md/],
    ['gone.md', '- [gone](docs/gone.md)\n', /broken link "docs\/gone\.md"/],
    ['relative.md', '- [up](../docs/guide.md)\n', /inside the repository/],
    ['absolute.md', '- [root](/docs/guide.md)\n', /inside the repository/],
    ['encoded.md', '- [up](%2e%2e/secret)\n', /inside the repository/]
  ]
  for (const [name, text, expected] of cases) {
    const p = project(t, { 'good.md': '- Good.\n', [name]: text })
    assert.throws(() => release(p.root, '1.1.0'), expected, name)
    assert.equal(p.read(), history)
    assert.ok(existsSync(join(p.root, 'changes/good.md')))
  }
  const p = project(t, { 'a.md': '- A.\n' })
  for (const version of ['v1.1.0', '1.1', '1.1.0\n## x']) assert.throws(() => release(p.root, version), /Invalid version/)
  assert.throws(() => release(p.root, '1.0.0'), /both Unreleased and 1\.0\.0/)
  assert.deepEqual(p.left(), ['README.md', 'a.md'])
})

test('links out of the project are never read, followed or removed', t => {
  const outside = project(t, { 'a.md': '- Outside.\n' })
  const p = project(t)
  symlinkSync(join(outside.root, 'changes/a.md'), join(p.root, 'changes/link.md'))
  assert.throws(() => release(p.root), /regular file/)
  rmSync(join(p.root, 'changes'), { recursive: true })
  symlinkSync(join(outside.root, 'changes'), join(p.root, 'changes'))
  assert.throws(() => release(p.root), /must be a directory/)
  rmSync(join(p.root, 'changes'))
  rmSync(join(p.root, 'CHANGELOG.md'))
  symlinkSync(join(outside.root, 'CHANGELOG.md'), join(p.root, 'CHANGELOG.md'))
  assert.throws(() => release(p.root), /regular file/)
  assert.equal(outside.read(), history)
  assert.deepEqual(outside.left(), ['README.md', 'a.md'])
})

test('the command acts on its own checkout and reports failures', t => {
  const p = project(t, { 'a.md': '- A.\n' })
  mkdirSync(join(p.root, 'tools'))
  copyFileSync(join(source, 'tools/changelog.mjs'), join(p.root, 'tools/changelog.mjs'))
  const run = (...args) => spawnSync(process.execPath, [join(p.root, 'tools/changelog.mjs'), ...args], { cwd: tmpdir(), encoding: 'utf8' })
  assert.match(run('check').stdout, /^1 changelog fragments are valid/)
  assert.match(run('show').stdout, /^## Unreleased\n\n- A\.\n- Old entry\./)
  for (const args of [[], ['show', '1.1.0'], ['release', '1.1.0', 'x']]) {
    const result = run(...args)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Usage/)
  }
  assert.equal(run('release', '1.1.0').status, 0)
  assert.match(p.read(), /## 1\.1\.0\n\n- A\./)
})
