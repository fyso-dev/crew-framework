#!/usr/bin/env node
// isolated-test: `node --test` sobre archivos de un worktree del crew, con un HOME temporal.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

function main({root = process.cwd(), homeName = 'CREW_TEST_APP_HOME', caddyName = 'CREW_TEST_CADDY', appFolder = 'app'} = {}) {
  const HELP = `isolated-test <worktree> [--node-path <dir>] [--caddy <binario>] -- <archivos de test>

    <worktree>   dentro de worktrees/
    --node-path  NODE_PATH para los tests (p. ej. un node_modules que tenga yaml)
    --caddy      CREW_TEST_CADDY
    archivos     relativos al worktree o absolutos dentro de él; no se aceptan flags

  Fija solo HOME y CREW_TEST_APP_HOME (temporales), NODE_PATH y CREW_TEST_CADDY.
  Salida: la de node --test · 2 uso inválido.`

  const WORKTREES = path.resolve(root,'worktrees')

  function fail(message) {
    console.error(`isolated-test: ${message}`)
    process.exit(2)
  }

  function real(target, what) {
    try { return fs.realpathSync(target) } catch { return fail(`no existe ${what}: ${target}`) }
  }

  const inside = (parent, child) => {
    const relative = path.relative(parent, child)
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  }

  const args = process.argv.slice(2)
  if (['help', '--help', '-h'].includes(args[0])) { console.log(HELP); process.exit(0) }
  const separator = args.indexOf('--')
  if (separator < 1) fail(`falta el worktree o "--"\n${HELP}`)
  const options = args.slice(0, separator)
  const files = args.slice(separator + 1)

  const worktree = real(options.shift(), 'el worktree')
  if (!inside(real(WORKTREES, 'la carpeta de worktrees'), worktree)) fail(`el worktree tiene que estar dentro de ${WORKTREES}`)
  if (!fs.statSync(worktree).isDirectory()) fail('el worktree no es una carpeta')

  let nodePath, caddy
  while (options.length) {
    const option = options.shift()
    if (option === '--node-path' && options.length) nodePath = real(options.shift(), '--node-path')
    else if (option === '--caddy' && options.length) caddy = real(options.shift(), '--caddy')
    else fail(`opción desconocida o sin valor: ${option}`)
  }

  if (!files.length) fail('no hay archivos de test')
  const tests = files.map(file => {
    if (file.startsWith('-')) fail(`no se aceptan flags: ${file}`)
    const resolved = real(path.resolve(worktree, file), 'el test')
    if (!inside(worktree, resolved)) fail(`el test está fuera del worktree: ${file}`)
    if (!fs.statSync(resolved).isFile()) fail(`no es un archivo: ${file}`)
    return resolved
  })

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-test-'))
  const appHome = path.join(home, appFolder)
  fs.mkdirSync(appHome)
  const env = { ...process.env, HOME: home, [homeName]: appHome }
  if (nodePath) env.NODE_PATH = nodePath
  if (caddy) env[caddyName] = caddy
  // Si esto ya corre dentro de `node --test`, la variable heredada silenciaría la salida del hijo.
  delete env.NODE_TEST_CONTEXT

  let result
  try {
    result = spawnSync(process.execPath, ['--test', ...tests], { cwd: worktree, env, stdio: 'inherit' })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
  if (result.error) fail(result.error.message)
  process.exit(result.status ?? 1)
}
module.exports = main
if (require.main === module) main()
