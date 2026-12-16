// node --test tools/archive-log.test.cjs
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const tool = path.join(__dirname, 'archive-log.cjs')

function board(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-log-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'board-state.md')
  const bullets = [1, 2, 3, 4].map(n => `- 2026-01-01 · arriba ${n}`)
  const sections = [1, 2, 3, 4, 5].flatMap(n => [`### sección ${n}`, '', `- cuerpo ${n}`, ''])
  fs.writeFileSync(file, ['# Estado', '## Decisiones', 'vigente', '## Log', '', ...bullets, '', ...sections].join('\n'))
  const run = (...args) => spawnSync(process.execPath, [tool, '--file', file, ...args], { encoding: 'utf8' })
  const read = () => fs.readFileSync(file, 'utf8')
  const archived = () => {
    const folder = path.join(dir, 'log-archivo')
    return fs.existsSync(folder) ? fs.readdirSync(folder).map(f => fs.readFileSync(path.join(folder, f), 'utf8')).join('') : ''
  }
  return { run, read, archived }
}

test('sin --apply no cambia nada', t => {
  const { run, read, archived } = board(t)
  const before = read()
  assert.equal(run('--keep', '6', '--top', '2').status, 0)
  assert.equal(read(), before)
  assert.equal(archived(), '')
})

test('conserva decisiones y los dos extremos, mueve el medio sin partir secciones ni perder líneas', t => {
  const { run, read, archived } = board(t)
  const before = read().split('\n').filter(Boolean)
  const result = run('--keep', '6', '--top', '2', '--apply')
  assert.equal(result.status, 0, result.stderr)
  const after = read()
  for (const text of ['vigente', 'arriba 1', 'arriba 2', '### sección 4', '- cuerpo 4', '### sección 5']) assert.match(after, new RegExp(text))
  for (const text of ['arriba 3', 'sección 1', 'sección 3']) assert.doesNotMatch(after, new RegExp(text))
  assert.match(archived(), /arriba 3[\s\S]*sección 3[\s\S]*cuerpo 3/)
  const all = after + archived()
  for (const line of before) assert.ok(all.includes(line), `se perdió: ${line}`)
  assert.equal(after.split('\n').filter(line => line === '## Log').length, 1)
})

test('una segunda corrida no vuelve a mover ni duplica el puntero', t => {
  const { run, read, archived } = board(t)
  run('--keep', '6', '--top', '2', '--apply')
  const once = read(), saved = archived()
  const again = run('--keep', '60', '--top', '2', '--apply')
  assert.match(again.stdout, /Nada que archivar/)
  assert.equal(read(), once)
  assert.equal(archived(), saved)
  assert.equal(once.match(/Entradas anteriores/g).length, 1)
})
