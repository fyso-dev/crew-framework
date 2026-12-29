import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../', import.meta.url))

test('the installed crew command ships only the Factory adapter and runs it in the target project', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-factory-release-')))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const env = {...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    npm_config_cache: join(root, 'cache')}
  const npm = (cwd, ...args) => execFileSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd, env, encoding: 'utf8',
  })
  const [pack] = JSON.parse(npm(source, 'pack', '--json', '--pack-destination', root))
  assert.deepEqual(pack.files.map(file => file.path).sort(), [
    'CHANGELOG.md', 'README.md', 'factory.mjs', 'package.json', 'tools/factory.mjs',
  ])
  const prefix = join(root, 'install')
  npm(root, 'install', '--global', '--prefix', prefix, join(root, pack.filename))

  const checkout = join(root, 'factory checkout')
  const project = join(root, 'target project')
  mkdirSync(join(checkout, 'bin'), {recursive: true})
  mkdirSync(project)
  writeFileSync(join(checkout, 'package.json'), JSON.stringify({name: '@fyso-dev/crew-factory'}))
  writeFileSync(join(checkout, 'bin', 'crew.js'), `
console.log(JSON.stringify({cwd: process.cwd(), args: process.argv.slice(2)}))
process.exitCode = 17
`)
  const cli = join(prefix, 'bin', 'crew')
  const args = ['steer', 'task-1', 'Use "quoted" text; keep $HOME literal']
  const call = (args, checkout) => spawnSync(cli, args, {cwd: project, encoding: 'utf8',
    env: {...env, CREW_FACTORY_CHECKOUT: checkout}})
  const result = call(args, checkout)
  assert.ifError(result.error)
  assert.equal(result.status, 17, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {cwd: project, args})
  for (const command of ['run', 'ui', 'dagu', 'mcp']) {
    const missing = call([command], '')
    assert.equal(missing.status, 1)
    assert.match(missing.stderr, /Set CREW_FACTORY_CHECKOUT/)
  }
})
