// node --test tools/isolated-test.test.cjs
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const tool = path.join(__dirname, 'isolated-runner.cjs')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-worktrees-'))
const worktrees = path.join(root,'worktrees')
fs.mkdirSync(worktrees)
test.after(() => fs.rmSync(root, {recursive:true, force:true}))
const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8', cwd:path.dirname(worktrees) })

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(worktrees, '.isolated-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('corre con HOME temporal, fija las variables y borra el HOME al terminar', t => {
  const dir = fixture(t)
  const out = path.join(dir, 'env.json')
  fs.writeFileSync(path.join(dir, 'a.test.cjs'), `require('node:test')('env', () => {
    require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({
      home: process.env.HOME, app: process.env.CREW_TEST_APP_HOME,
      nodePath: process.env.NODE_PATH, caddy: process.env.CREW_TEST_CADDY, cwd: process.cwd() }))
  })`)
  const result = run(dir, '--node-path', dir, '--caddy', process.execPath, '--', 'a.test.cjs')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const env = JSON.parse(fs.readFileSync(out, 'utf8'))
  assert.notEqual(env.home, os.homedir())
  assert.equal(env.app, path.join(env.home, 'app'))
  assert.equal(env.nodePath, fs.realpathSync(dir))
  assert.equal(env.caddy, fs.realpathSync(process.execPath))
  assert.equal(env.cwd, fs.realpathSync(dir))
  assert.equal(fs.existsSync(env.home), false)
})

test('propaga la falla de los tests', t => {
  const dir = fixture(t)
  fs.writeFileSync(path.join(dir, 'b.test.cjs'), "require('node:test')('x', () => { throw Error('no') })")
  assert.equal(run(dir, '--', 'b.test.cjs').status, 1)
})

test('rechaza worktrees ajenos, archivos de afuera, flags y falta de --', t => {
  const dir = fixture(t)
  fs.writeFileSync(path.join(dir, 'c.test.cjs'), '')
  fs.symlinkSync(tool, path.join(dir, 'escape.test.cjs'))
  const cases = [
    [os.tmpdir(), '--', 'x'],
    [worktrees, '--', 'x'],
    [dir, '--', tool],
    [dir, '--', '../../tools/isolated-test'],
    [dir, '--', 'escape.test.cjs'],
    [dir, '--', '--require=c.test.cjs'],
    [dir, '--import', 'x', '--', 'c.test.cjs'],
    [dir, '--'],
    [dir, 'c.test.cjs'],
  ]
  for (const args of cases) assert.equal(run(...args).status, 2, args.join(' '))
})
