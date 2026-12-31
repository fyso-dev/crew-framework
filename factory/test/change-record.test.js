import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { recordChange } from '../scripts/change-record.mjs'

const script = fileURLToPath(new URL('../scripts/change-record.mjs', import.meta.url))
const env = {
  ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
}

function repository(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'record-')))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'repo')
  mkdirSync(root)
  const git = (...args) => execFileSync('git', args, { cwd: root, env, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'base')
  return { temp, root, git }
}

function saveRun(root, id, changes = {}) {
  const agent = { provider: 'codex', model: 'gpt-6.2-sol' }
  const cwd = '/private/var/folders/aa/T/crew-' + id
  const state = {
    task: {
      id, title: 'Agregar ayuda', files: ['bin/crew.js'], checks: [['npm', 'test']],
      workflow: { criteria: ['La ayuda\nmuestra un ejemplo'], mode: 'auto', planner: agent, reviewer: agent,
        worker: { provider: 'claude', model: 'sonnet' }, maxAttempts: 3 },
    },
    workspace: { cwd, branch: 'crew/' + id, base: 'a'.repeat(40) },
    phase: 'review', workerAttempts: 2,
    plan: 'Plan\n```js\nx\n```\n````\nEditar ' + cwd + '/bin/crew.js y ' + homedir() + '/notas, /Users/otra/x',
    lastReview: { verdict: 'approved', findings: [], candidate: { digest: 'd1g', tree: 'tr33' } },
    checkFailures: [{ output: 'SALIDA-DE-CONTROL' }],
    ...changes,
  }
  const folder = join(root, '.git', 'crew-runs', id)
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'state.json'), JSON.stringify(state))
  writeFileSync(join(folder, 'steer-1.json'), JSON.stringify({ instruction: 'INSTRUCCION-PRIVADA' }))
}

const plan = (root, name) => join(root, 'docs', 'changes', name, 'plan.md')

test('exports the approved plan without private data', t => {
  const { root } = repository(t)
  saveRun(root, 'run1')
  assert.equal(recordChange({ cwd: root, id: 'run1', name: 'ayuda' }), join('docs', 'changes', 'ayuda', 'plan.md'))
  const text = readFileSync(plan(root, 'ayuda'), 'utf8')
  for (const expected of ['run1', 'a'.repeat(40), 'Agregar ayuda', '- La ayuda muestra un ejemplo', '`bin/crew.js`',
    '["npm","test"]', 'codex · gpt-6.2-sol', 'claude · sonnet', 'auto (sin aprobación humana)', '2 de 3',
    'Veredicto: approved', 'd1g', 'tr33', 'Sin hallazgos', '<worktree>/bin/crew.js', '~/notas, ~/x']) {
    assert.ok(text.includes(expected), expected)
  }
  for (const secret of ['INSTRUCCION-PRIVADA', 'SALIDA-DE-CONTROL', homedir(), '/var/folders', '/Users/otra']) {
    assert.ok(!text.includes(secret), secret)
  }
})

test('fences the plan with more backticks than it contains', t => {
  const { root } = repository(t)
  saveRun(root, 'run1')
  recordChange({ cwd: root, id: 'run1' })
  const text = readFileSync(plan(root, 'run1'), 'utf8')
  assert.match(text, /## Plan aprobado\n\n`````text\nPlan\n[\s\S]*\n````\n[\s\S]*\n`````\n\n## Revisión/)
})

test('works from a worktree and writes into it', t => {
  const { temp, root, git } = repository(t)
  saveRun(root, 'run1')
  const worktree = join(temp, 'wt')
  git('worktree', 'add', '-q', '-b', 'other', worktree)
  const result = spawnSync(process.execPath, [script, 'run1', '--name', 'desde-wt'], { cwd: worktree, env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(existsSync(plan(worktree, 'desde-wt')))
  assert.ok(!existsSync(join(root, 'docs')))
})

test('refuses runs that cannot be exported', t => {
  const { root } = repository(t)
  saveRun(root, 'sin-plan', { plan: undefined })
  saveRun(root, 'pausada', { phase: 'paused' })
  saveRun(root, 'con-cambios', { lastReview: { verdict: 'changes-requested', findings: [] } })
  saveRun(root, 'sin-workflow', { task: { id: 'sin-workflow' } })
  const refused = [['falta', /No hay estado/], ['sin-plan', /plan de workflow/], ['sin-workflow', /plan de workflow/],
    ['pausada', /estado review/], ['con-cambios', /estado review/]]
  for (const [id, message] of refused) assert.throws(() => recordChange({ cwd: root, id }), message, id)
  assert.ok(!existsSync(join(root, 'docs')))
})

test('rejects path traversal and keeps an existing plan', t => {
  const { root } = repository(t)
  saveRun(root, 'run1')
  for (const name of ['../x', 'a/b', '..', '_template', '']) {
    assert.throws(() => recordChange({ cwd: root, id: 'run1', name }), /Nombre inválido/, name)
  }
  assert.throws(() => recordChange({ cwd: root, id: '../run1' }), /ID de tarea inválido/)
  recordChange({ cwd: root, id: 'run1' })
  writeFileSync(plan(root, 'run1'), 'propio')
  assert.throws(() => recordChange({ cwd: root, id: 'run1' }), /Ya existe/)
  assert.equal(readFileSync(plan(root, 'run1'), 'utf8'), 'propio')
})
