import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { sep } from 'node:path'
import test from 'node:test'
import { planTests } from './test-plan.mjs'

const plan = (...changes) => planTests({ changes })

test('the full plan covers exactly the files in both npm test commands', () => {
  const full = plan()
  for (const [name, prefix, script] of [['framework', '', 'test:framework'], ['factory', 'factory/', 'test']]) {
    const cwd = new URL('../' + prefix, import.meta.url)
    const { scripts } = JSON.parse(readFileSync(new URL('package.json', cwd), 'utf8'))
    const globs = [...scripts[script].matchAll(/"([^"]+\.test\.[cm]?js)"/g)].map(match => match[1])
    assert.ok(globs.length, 'check the test command in ' + prefix + 'package.json')
    const expected = globSync(globs, { cwd }).map(path => prefix + path.split(sep).join('/')).sort()
    assert.deepEqual(full[name].files, expected)
  }
})

test('documentation keeps repository checks and executable examples keep their runtime test', () => {
  const docs = plan('README.md', 'changes/example.md', 'docs/INDEX.md', 'tests/fixtures/INDEX.md')
  assert.deepEqual(docs.framework.files, [
    'tests/changed.test.mjs', 'tests/changelog.test.mjs', 'tests/docs.test.mjs', 'tests/map.test.mjs','tests/test-plan.test.mjs',
  ])
  assert.deepEqual(docs.factory.files, ['factory/test/audit-workflow.test.js'])
  const guide = plan('docs/implementing-flows.md')
  assert.deepEqual(guide.framework.files, ['crew-ui/stage-plan.test.mjs', ...docs.framework.files])
})

test('a mixed change includes each affected test once across both packages and the add-on', () => {
  const framework = ['crew-ui/operator.test.mjs', 'tests/project.test.mjs', 'tools/archive-log.test.cjs']
  const factory = ['factory/test/block-plan.test.js', 'factory/addons/templates/test/scaffold.test.mjs']
  const selected = plan(...framework, ...factory, 'factory/addons/templates/README.md', 'changes/example.md')
  const checks = plan('INDEX.md')
  assert.deepEqual(selected.framework.files, [...checks.framework.files, ...framework].sort())
  assert.deepEqual(selected.factory.files, [...checks.factory.files, ...factory].sort())
  assert.deepEqual(plan('factory/addons/templates/README.md').factory.files, [...checks.factory.files, factory[1]].sort())
})

test('a dashboard asset selects the assembled page, HTTP and installed package consumers', () => {
  const selected = plan('crew-ui/styles/base.css')
  assert.equal(selected.framework.full, false)
  assert.equal(selected.factory.full, false)
  for (const file of ['crew-ui/operator-chat.test.mjs', 'crew-ui/skins.test.mjs', 'crew-ui/hosted-mode.test.mjs',
    'crew-ui/crew-ui.test.mjs', 'crew-ui/human-action-apply.test.mjs', 'tests/distribution.test.mjs']) {
    assert.ok(selected.framework.files.includes(file), file)
  }
  for (const file of ['crew-ui/scripts/state.js', 'crew-ui/index.html', 'crew-ui/dashboard-source.mjs']) {
    assert.deepEqual(plan(file).framework.files, selected.framework.files)
  }
})

test('Factory test helpers also exercise the Framework flows and CLI that import them', () => {
  const selected = plan('factory/test-support/flow.js')
  assert.equal(selected.factory.full, true)
  for (const file of ['crew-ui/factory-flow.test.mjs', 'crew-ui/pr-feed.test.mjs',
    'crew-ui/start-ticket.test.mjs', 'tests/pr-feed.test.mjs']) {
    assert.ok(selected.framework.files.includes(file), file)
  }
})

test('operator changes keep the dashboard, CLI caller and package tests, plus any edited queue test', () => {
  const { framework, factory } = plan('crew-ui/operator.mjs', 'crew-ui/mcp-crew.mjs', 'crew-ui/scripts/state.js')
  for (const file of ['crew-ui/operator.test.mjs', 'crew-ui/flows.test.mjs', 'crew-ui/operator-chat.test.mjs',
    'tests/agent-context.test.mjs', 'tests/roles-import.test.mjs', 'tests/distribution.test.mjs']) {
    assert.ok(framework.files.includes(file), file)
  }
  assert.equal(factory.full, false)
  assert.ok(!framework.files.includes('tests/queue-plan.test.mjs'))
  const mixed = plan('crew-ui/operator.mjs', 'tests/queue-plan.test.mjs')
  assert.ok(mixed.framework.files.includes('tests/queue-plan.test.mjs'))
})

test('isolated installation and human action fixtures select all their consumers', () => {
  const selected = plan('tests/fixtures/installed-crew.mjs', 'tests/fixtures/human-action.mjs')
  assert.deepEqual(selected.framework.files, [...plan('README.md').framework.files,
    'crew-ui/human-action-cli.test.mjs', 'crew-ui/human-actions.test.mjs',
    'tests/agent-context.test.mjs', 'tests/distribution.test.mjs', 'tests/portable-context.test.mjs',
  ].sort())
})

test('shared code expands the affected suites even alongside narrowly targeted changes', () => {
  for (const [path, framework, factory] of [
    ['crew-ui/redact.mjs', true, false], ['tests/fixtures/evolution-queue.mjs', true, false],
    ['factory/test-support/request.js', false, true], ['factory/evals/run.mjs', false, true],
    ['crew-ui/factory-stage.mjs', true, true], ['factory/src/engine.js', true, true],
    ['factory/bin/crew.js', true, true], ['core/roles/README.md', true, false],
    ['core/AGENTS.md', true, true],
    ['changes/example.test.md', true, true], ['changes/subdir/note.md', true, true],
    ['package.json', true, true], ['.github/workflows/ci.yml', true, true],
    ['tests/changed.mjs', true, true], ['tests/test-plan.mjs', true, true], ['unknown/new.mjs', true, true],
  ]) {
    const result = plan('tests/map.test.mjs', path, 'docs/INDEX.md')
    assert.deepEqual([result.framework.full, result.factory.full], [framework, factory], path)
  }
})
