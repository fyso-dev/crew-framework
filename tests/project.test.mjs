import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { initialize, status, update } from '../tools/project.mjs'

const version = '0.2.0'
const ignoreRules = ['/history/', '/debug/', '/live.log', '/sessions/', '/proposals/', '/human-actions/', '/pr-feed/']

function inProject(work) {
  const previous = process.cwd()
  const root = mkdtempSync(path.join(os.tmpdir(), 'crew-project-'))
  try {
    process.chdir(root)
    return work(root)
  } finally {
    process.chdir(previous)
    rmSync(root, { recursive: true, force: true })
  }
}

function writeLegacy(root, extras = {}) {
  mkdirSync(path.join(root, '.crew'), { recursive: true })
  writeFileSync(path.join(root, '.crew', 'project.json'), JSON.stringify({
    name: 'old-project',
    framework: '0.1.0',
    purpose: 'Keep this purpose',
    originalField: { keep: true },
    ...extras,
  }, null, 2) + '\n')
}

test('init leaves a clean checkout of this repository unchanged', () => inProject(root => {
  const checkout = fileURLToPath(new URL('..', import.meta.url))
  const tracked = execFileSync('git', ['ls-files', '-z', '--', '.crew'], { cwd: checkout, encoding: 'utf8' })
  for (const file of tracked.split('\0').filter(Boolean)) {
    mkdirSync(path.dirname(file), { recursive: true })
    copyFileSync(path.join(checkout, file), file)
  }
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${os.devNull}`, ...args,
  ], { cwd: root, encoding: 'utf8' })
  git('init', '--quiet')
  git('add', '--all')
  git('commit', '--quiet', '-m', 'tracked Crew files')

  execFileSync(process.execPath, [path.join(checkout, 'crew.mjs'), 'init'], { cwd: root, stdio: 'pipe' })

  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '')
}))

test('initializes portable local structure and is idempotent around custom files', () => inProject(root => {
  writeFileSync('tasks.jsonl', 'unrelated root task\n')
  const first = initialize(version, 'A local project')
  const config = JSON.parse(readFileSync('.crew/config.json', 'utf8'))
  assert.deepEqual(config, { name: path.basename(root), framework: version, purpose: 'A local project' })
  assert.equal(readFileSync('.crew/purpose.md', 'utf8'), 'A local project\n')
  for (const directory of ['agents', 'skills', 'knowledge', 'history']) {
    assert.equal(statSync(path.join('.crew', directory)).isDirectory(), true)
  }
  assert.equal(readFileSync('.crew/history/tasks.jsonl', 'utf8'), '')
  assert.equal(statSync('.crew/history/tasks.jsonl').mode & 0o777, 0o600)
  assert.equal(readFileSync('tasks.jsonl', 'utf8'), 'unrelated root task\n')
  for (const rule of ignoreRules) assert.ok(readFileSync('.crew/.gitignore', 'utf8').split('\n').includes(rule))
  assert.deepEqual(first, {
    name: path.basename(root),
    framework: version,
    installed: version,
    compatible: true,
    coreInstructionsPath: first.coreInstructionsPath,
  })
  assert.ok(path.isAbsolute(first.coreInstructionsPath))
  assert.ok(first.coreInstructionsPath.endsWith(path.join('core', 'AGENTS.md')))

  writeFileSync('.crew/purpose.md', 'custom purpose\n')
  writeFileSync('.crew/agents/custom.md', 'custom agent\n')
  const configBytes = readFileSync('.crew/config.json', 'utf8')
  initialize(version, 'A replacement purpose')
  assert.equal(readFileSync('.crew/config.json', 'utf8'), configBytes)
  assert.equal(readFileSync('.crew/purpose.md', 'utf8'), 'custom purpose\n')
  assert.equal(readFileSync('.crew/agents/custom.md', 'utf8'), 'custom agent\n')
}))

test('installs the tool maker by default, backfills updates and preserves project customizations', () => inProject(() => {
  const role = '.crew/agents/tool-maker.md'
  initialize(version)
  const initial = readFileSync(role, 'utf8')
  assert.match(initial, /^description: .*repetitive.*tokens/m)
  assert.equal(statSync(role).mode & 0o777, 0o600)
  const ignores = () => readFileSync('.crew/.gitignore','utf8').split('\n').filter(rule => rule === '/agents/tool-maker.md')
  assert.equal(ignores().length, 1)
  rmSync(role)
  update(version)
  assert.equal(readFileSync(role, 'utf8'), initial)
  writeFileSync(role, 'Local tool maker policy\n')
  initialize(version)
  update('0.2.1')
  assert.equal(readFileSync(role, 'utf8'), 'Local tool maker policy\n')
  assert.equal(ignores().length, 1)
}))

test('a pre-existing custom tool maker keeps its own tracking policy', () => inProject(() => {
  mkdirSync('.crew/agents', {recursive:true})
  writeFileSync('.crew/agents/tool-maker.md', 'Project-maintained role\n')
  initialize(version)
  assert.equal(readFileSync('.crew/agents/tool-maker.md','utf8'), 'Project-maintained role\n')
  assert.ok(!readFileSync('.crew/.gitignore','utf8').includes('/agents/tool-maker.md'))
}))

test('an upgrade installs the default role only after compatibility checks and rejects aliases', () => inProject(() => {
  mkdirSync('.crew')
  writeFileSync('.crew/config.json', JSON.stringify({name:'existing', framework:version}))
  assert.throws(() => update('1.0.0'), /major/)
  assert.throws(() => statSync('.crew/agents'), {code:'ENOENT'})
  update('0.2.1')
  const role = '.crew/agents/tool-maker.md'
  assert.ok(statSync(role).isFile())
  assert.ok(readFileSync('.crew/.gitignore','utf8').includes('/agents/tool-maker.md'))
  rmSync(role)
  symlinkSync('../config.json', role)
  assert.throws(() => update('0.2.1'), /Unsafe/)
}))

test('migrates legacy config and private history without losing original fields', () => inProject(root => {
  writeLegacy(root)
  writeFileSync('.crew/tasks.jsonl', 'private legacy history\n')
  writeFileSync('tasks.jsonl', 'do not replace migrated history\n')
  const result = initialize(version, 'ignored for legacy')
  const config = JSON.parse(readFileSync('.crew/config.json', 'utf8'))
  assert.equal(config.name, 'old-project')
  assert.equal(config.framework, '0.1.0')
  assert.equal(config.purpose, 'Keep this purpose')
  assert.deepEqual(config.originalField, { keep: true })
  assert.equal(readFileSync('.crew/purpose.md', 'utf8'), 'Keep this purpose\n')
  assert.equal(readFileSync('.crew/history/tasks.jsonl', 'utf8'), 'private legacy history\n')
  assert.equal(readFileSync('tasks.jsonl', 'utf8'), 'do not replace migrated history\n')
  assert.equal(result.compatible, false)
  initialize(version)
  assert.equal(JSON.parse(readFileSync('.crew/config.json', 'utf8')).originalField.keep, true)
  assert.equal(readFileSync('.crew/history/tasks.jsonl', 'utf8'), 'private legacy history\n')
}))

test('moves root history only when a 0.1.0 Crew checkout proves the legacy layout', () => {
  inProject(root => {
    writeLegacy(root)
    writeFileSync('tasks.jsonl', 'legacy root history\n')
    initialize(version)
    assert.equal(readFileSync('.crew/history/tasks.jsonl', 'utf8'), 'legacy root history\n')
    assert.throws(() => readFileSync('tasks.jsonl', 'utf8'), { code: 'ENOENT' })
  })
  inProject(root => {
    writeFileSync('tasks.jsonl', 'unrelated root file\n')
    initialize(version)
    assert.equal(readFileSync('tasks.jsonl', 'utf8'), 'unrelated root file\n')
    assert.equal(readFileSync('.crew/history/tasks.jsonl', 'utf8'), '')
  })
})

test('updates legacy projects through migration and advances only the framework pin', () => inProject(root => {
  writeLegacy(root)
  writeFileSync('tasks.jsonl', 'legacy history\n')
  mkdirSync('.crew/skills', { recursive: true })
  writeFileSync('.crew/skills/local.md', 'keep local skill\n')
  const result = update(version)
  const config = JSON.parse(readFileSync('.crew/config.json', 'utf8'))
  assert.equal(config.framework, version)
  assert.equal(config.name, 'old-project')
  assert.equal(config.purpose, 'Keep this purpose')
  assert.deepEqual(config.originalField, { keep: true })
  assert.equal(readFileSync('.crew/history/tasks.jsonl', 'utf8'), 'legacy history\n')
  assert.equal(readFileSync('.crew/skills/local.md', 'utf8'), 'keep local skill\n')
  assert.equal(result.compatible, true)
  assert.equal(result.framework, version)
  assert.equal(JSON.parse(readFileSync('.crew/project.json', 'utf8')).framework, '0.1.0')
}))

test('reports compatibility only for an exact pin and rejects downgrade, major jumps, and invalid semver', () => inProject(root => {
  mkdirSync('.crew', { recursive: true })
  writeFileSync('.crew/config.json', JSON.stringify({ name: 'project', framework: '0.1.0', purpose: 'local', keep: 9 }, null, 2) + '\n')
  assert.equal(status(version).compatible, false)
  update(version)
  const before = readFileSync('.crew/config.json', 'utf8')
  assert.throws(() => update('0.1.9'), /downgrade/u)
  assert.throws(() => update('1.0.0'), /major version/u)
  assert.throws(() => update('v0.2.0'), /semantic version/u)
  assert.equal(readFileSync('.crew/config.json', 'utf8'), before)
  const result = update(version)
  const config = JSON.parse(readFileSync('.crew/config.json', 'utf8'))
  assert.equal(result.compatible, true)
  assert.equal(config.framework, version)
  assert.equal(config.keep, 9)
  assert.equal(config.purpose, 'local')
}))

test('private chat, recovery, measurements, workflow and board records are ignored after init and compatible updates', () => inProject(() => {
  execFileSync('git',['init','--quiet'])
  initialize(version)
  const file = '.crew/.gitignore'
  const privateFiles = ['operator-chat/thread.json','recovery/task/work.patch',
    'optimization/roles.json','optimization/launches/model.json','history/pending/file','history/batch.events.head',
    'board-monitor.json','board-evidence.json','board-state.md','.board-state.md.sample.tmp','scheduler/board-monitor/snapshot.json',
    'scheduler/dagu/connection.json','flows/app-42.json','flows-archive/app-42.json','delivery-chains/record.json','approvals/app-42.json',
    'human-actions/00000000-0000-4000-8000-000000000000/proposal.json']
    .map(s => '.crew/'+s)
  const check = () => {
    const output = execFileSync('git',['check-ignore','--no-index','--stdin'],{
      input:[...privateFiles,'.crew/config.json','.crew/agents/local.md','.crew/flows.json','.crew/workflow.json'].join('\n')+'\n',encoding:'utf8',
    })
    assert.deepEqual(output.trim().split('\n'),privateFiles)
  }
  check()
  writeFileSync('.crew/board-state.md', 'Existing manual decision\n')
  writeFileSync(file,'/custom/\n/agents/tool-maker.md')
  assert.throws(() => update('1.0.0'),/major/)
  assert.equal(readFileSync(file,'utf8'),'/custom/\n/agents/tool-maker.md')
  update(version)
  check()
  assert.equal(readFileSync('.crew/board-state.md','utf8'), 'Existing manual decision\n')
  const bytes = readFileSync(file,'utf8')
  assert.ok(bytes.startsWith('/custom/\n/agents/tool-maker.md\n'))
  update(version)
  initialize(version)
  assert.equal(readFileSync(file,'utf8'),bytes)
  rmSync(file)
  writeFileSync('external','do not modify')
  linkSync('external',file)
  assert.throws(() => update(version),/Unsafe/)
  assert.equal(readFileSync('external','utf8'),'do not modify')
}))
