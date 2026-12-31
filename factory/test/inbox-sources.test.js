import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ScopeError, snapshot } from '../src/engine.js'
import { writeFakeCli } from '../test-support/fake-cli.js'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
const criteria = '## Criterios de aceptación\n\n- Un catálogo vacío devuelve una lista vacía.\n'
const withFiles = (...files) => '## Archivos\n\n' + files.map(file => '- ' + file + '\n').join('') + '\n' + criteria
const label = { type: 'github', repository: 'owner/repo', label: 'crew-ready' }
const board = { type: 'github-project', owner: 'owner', number: 2, status: 'Listo para Crew', repository: 'owner/repo' }
const checks = [[process.execPath, '-e', '']]
const scope = { allow: ['src/**', 'test/**'], deny: ['.github/**'], protected: ['test/**', 'package.json'] }

function fixture(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-sources-')))
  const root = join(temp, 'repo')
  const bin = join(temp, 'bin')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(bin)
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH, SOURCES_TEST: temp,
    GIT_CONFIG_GLOBAL: join(temp, 'global'), GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  git('init', '-b', 'main')
  writeFileSync(join(root, 'src/catalogo.js'), 'base\n')
  writeFileSync(join(root, 'src/inventario.js'), 'base\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Baseline')
  const script = (name, code) => writeFakeCli(join(bin, name), code)
  script('gh', String.raw`
const fs = require('node:fs')
const dir = process.env.SOURCES_TEST
const args = process.argv.slice(2)
fs.appendFileSync(dir + '/gh.log', JSON.stringify(args) + '\n')
if (fs.existsSync(dir + '/move-base')) {
  fs.unlinkSync(dir + '/move-base')
  require('node:child_process').execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Move base'], { cwd: dir + '/repo' })
}
const issues = JSON.parse(fs.readFileSync(dir + '/issues.json'))
const url = number => 'https://github.com/owner/repo/issues/' + number
if (!args.includes('graphql')) {
  console.log(JSON.stringify([issues.map(({ number, title, body }) => ({
    number, title, body, state: 'open', html_url: url(number), labels: [{ name: 'crew-ready' }],
  }))]))
} else {
  const status = 'Listo para Crew'
  const nodes = issues.map(({ number, title, body }) => ({
    id: 'item-' + number, type: 'ISSUE', isArchived: false,
    fieldValueByName: { __typename: 'ProjectV2ItemFieldSingleSelectValue', name: status, optionId: 'option' },
    content: { __typename: 'Issue', number, title, body, url: url(number), state: 'OPEN', repository: { nameWithOwner: 'Owner/Repo' } },
  }))
  console.log(JSON.stringify({ data: { organization: { projectV2: {
    id: 'project', number: 2, closed: false,
    field: { __typename: 'ProjectV2SingleSelectField', id: 'field', name: 'Status', options: [{ id: 'option', name: status }] },
    items: { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes },
  } } } }))
}
`)
  script('codex', String.raw`
const fs = require('node:fs')
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', () => {
  const role = prompt.startsWith('Review this checked candidate') ? 'reviewer'
    : process.argv.includes('read-only') ? 'planner' : 'worker'
  fs.appendFileSync(process.env.SOURCES_TEST + '/agents.log', role + '\n')
  if (role === 'worker') fs.appendFileSync(process.env.SOURCES_EDIT ?? 'src/catalogo.js', 'edited\n')
  else {
    const text = role === 'planner' ? 'Update the catalog' : '{"verdict":"approved","findings":[]}'
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
  }
  console.log(JSON.stringify({ type: 'turn.completed' }))
})
`)
  t.after(() => {
    for (const record of git('worktree', 'list', '--porcelain', '-z').split('\0\0').slice(1)) {
      const field = record.split('\0')[0]
      if (field.startsWith('worktree ')) git('worktree', 'remove', '--force', field.slice(9))
    }
    rmSync(temp, { recursive: true, force: true })
  })
  const runs = join(root, '.git', 'crew-runs')
  const lines = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []
  const crew = (args, extra = {}) => spawnSync(process.execPath, [cli, ...args], {
    cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 30_000,
  })
  return {
    temp, root, git, crew,
    inbox(source, task, bodies) {
      writeFileSync(join(temp, 'issues.json'), JSON.stringify(bodies.map((body, index) => ({
        number: index + 1, title: 'Private title', body,
      }))))
      writeFileSync(join(temp, 'inbox.json'), JSON.stringify({ source, task }))
      return crew(['inbox', join(temp, 'inbox.json'), '--once'])
    },
    read(source, task, bodies) {
      writeFileSync(join(temp, 'issues.json'), JSON.stringify(bodies.map((body, index) => ({
        number: index + 1, title: 'Private title', body,
      }))))
      const module = new URL('../src/inbox.js', import.meta.url).href
      const result = spawnSync(process.execPath, ['--input-type=module', '-e',
        `import { readInbox } from ${JSON.stringify(module)}
console.log(JSON.stringify(readInbox(process.cwd(), JSON.parse(process.argv[1]))))`,
        JSON.stringify({ source, task })], { cwd: root, env, encoding: 'utf8' })
      return { ...result, entries: result.status === 0 ? JSON.parse(result.stdout) : undefined }
    },
    agents: () => lines(join(temp, 'agents.log')),
    gh: () => lines(join(temp, 'gh.log')).map(line => JSON.parse(line)),
    plans: () => (existsSync(runs) ? readdirSync(runs) : []).filter(file => /^queue-.*\.jsonl$/.test(file)).flatMap(file =>
      lines(join(runs, file)).map(line => JSON.parse(line)).filter(event => event.type === 'plan')
        .map(({ files }) => ({ id: file.slice(0, -6), files }))),
  }
}

function ok(result) {
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result
}

test('each issue plans only its own files and rejected issues are never reserved', t => {
  const f = fixture(t)
  const task = { scope, checks, workflow: { mode: 'supervised' } }
  const result = f.inbox(label, task, [
    withFiles('src/catalogo.js'), withFiles('src/inventario.js'), criteria,
    withFiles('../secreto'), withFiles('test/catalogo.test.js'), withFiles('.github/workflows/ci.yml'),
  ])
  assert.deepEqual(f.plans().map(plan => plan.files).sort(), [['src/catalogo.js'], ['src/inventario.js']])
  for (const number of [3, 4, 5, 6]) {
    assert.ok(result.stderr.includes('owner/repo#' + number + ': Alcance de archivos fuera de política'), result.stderr)
  }
  assert.doesNotMatch(result.stderr, /secreto|workflows|Private title/)
  assert.deepEqual(f.agents(), ['planner', 'planner'])
})

test('an approved plan keeps its files after the issue asks for more', t => {
  const f = fixture(t)
  const task = { scope, checks, workflow: { mode: 'supervised' } }
  f.inbox(label, task, [withFiles('src/catalogo.js')])
  const [{ id }] = f.plans()
  f.inbox(label, task, [withFiles('src/catalogo.js', 'src/inventario.js')])
  assert.deepEqual(f.plans().map(plan => plan.files.length).sort(), [1, 2])
  const approved = f.crew(['approve', id], { SOURCES_EDIT: 'src/inventario.js' })
  assert.notEqual(approved.status, 0)
  assert.match(approved.stdout + approved.stderr, /src\/inventario\.js/)
  assert.ok(!f.agents().includes('reviewer'))
})

test('fixed files ignore the issue section and ambiguous policies are rejected', t => {
  const f = fixture(t)
  const task = { files: ['src/catalogo.js'], checks, workflow: { mode: 'auto' } }
  const { entries } = f.read(label, task, [criteria, withFiles('src/inventario.js')])
  assert.deepEqual(entries.map(entry => entry.task.files), [['src/catalogo.js'], ['src/catalogo.js']])
  const both = f.read(label, { ...task, scope }, [criteria])
  assert.match(both.stderr, /either files or scope/)
})

test('label and board sources share identity, revision and the historical hash', t => {
  const f = fixture(t)
  const task = {
    files: ['src/catalogo.js'], checks: [['npm', 'test']], workflow: {},
    delivery: { repository: 'owner/repo', base: 'main', title: 'Entrega', requiredChecks: ['build'] },
  }
  const byLabel = f.read(label, task, [criteria]).entries
  const byBoard = f.read(board, task, [criteria])
  assert.deepEqual(byBoard.entries, byLabel, byBoard.stderr)
  assert.equal(byLabel[0].task.delivery.title, 'Entrega (#1)')
  // Recorded with src/inbox.js from e40319d for this same issue and policy.
  assert.equal(byLabel[0].id, 'github-65e67edb418c5620744f75c2a6600d4f6ff8614c')
  assert.equal(byLabel[0].revision, '0f9065a647181202fd7ac3c1ef7f8e976f84d95c362e558ab6d57f149359076f')
  const edited = criteria + '- Otro criterio.\n'
  const changed = f.read(board, task, [edited]).entries
  assert.deepEqual(changed, f.read(label, task, [edited]).entries)
  assert.notEqual(changed[0].revision, byLabel[0].revision)
  const dynamic = { scope, checks, workflow: {} }
  assert.deepEqual(f.read(board, dynamic, [withFiles('src/catalogo.js')]).entries,
    f.read(label, dynamic, [withFiles('src/catalogo.js')]).entries)
})

for (const [first, second] of [[label, board], [board, label]]) {
  test('switching from ' + first.type + ' to ' + second.type + ' reuses the reservation', t => {
    const f = fixture(t)
    const task = { files: ['src/catalogo.js'], checks, workflow: { mode: 'auto' } }
    ok(f.inbox(first, task, [criteria]))
    const plans = f.plans()
    assert.equal(plans.length, 1)
    assert.deepEqual(f.agents(), ['planner', 'worker', 'reviewer'])
    ok(f.inbox(second, task, [criteria]))
    assert.deepEqual(f.plans(), plans)
    assert.equal(f.agents().length, 3)
    const queries = f.gh().filter(args => args.includes('graphql'))
    assert.ok(queries.length > 0)
    assert.ok(queries.every(args => !args.join(' ').includes('mutation')))
  })
}

test('a candidate link that leaves the worktree is out of scope', t => {
  const f = fixture(t)
  const workspace = { cwd: f.root, branch: 'main', base: f.git('rev-parse', 'HEAD') }
  const link = target => {
    rmSync(join(f.root, 'src/enlace.js'), { force: true })
    symlinkSync(target, join(f.root, 'src/enlace.js'))
    return snapshot(workspace, new Set(['src/enlace.js']), () => {})
  }
  assert.deepEqual(link('catalogo.js').files, ['src/enlace.js'])
  symlinkSync(tmpdir(), join(f.root, 'src/externo'))
  f.git('add', 'src/externo')
  f.git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Link')
  workspace.base = f.git('rev-parse', 'HEAD')
  for (const target of ['../../secreto', tmpdir(), '/no-existe/secreto', 'externo/futuro.js']) assert.throws(() => link(target), ScopeError)
})

test('a file can replace an allowed directory', t => {
  const f = fixture(t)
  const workspace = { cwd: f.root, branch: 'main', base: f.git('rev-parse', 'HEAD') }
  rmSync(join(f.root, 'src'), { recursive: true })
  writeFileSync(join(f.root, 'src'), 'flat')
  const files = ['src', 'src/catalogo.js', 'src/inventario.js']
  assert.deepEqual(snapshot(workspace, new Set(files), () => {}).files.sort(), files)
})

test('a base that moves after the scope check waits for the next pass', t => {
  const f = fixture(t)
  const task = { scope, checks, workflow: { mode: 'auto' } }
  writeFileSync(join(f.temp, 'move-base'), '')
  assert.match(ok(f.inbox(label, task, [withFiles('src/catalogo.js')])).stdout, /la base cambió/)
  assert.deepEqual(f.agents(), [])
  ok(f.inbox(label, task, [withFiles('src/catalogo.js')]))
  assert.deepEqual(f.agents(), ['planner', 'worker', 'reviewer'])
})
