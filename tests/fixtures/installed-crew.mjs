import { execFileSync } from 'node:child_process'
import { after } from 'node:test'
import { cpSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const runNpm = (root, cwd, ...args) => execFileSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
  cwd, encoding: 'utf8', env: { ...process.env, npm_config_cache: join(root, 'cache') },
})

// One pristine offline package install per test file. Each test receives its
// own copied npm prefix so install and upgrade journeys can mutate freely.
export function installedCrewFixture(source, validatePack = () => {}) {
  let base
  after(() => {
    if (base) rmSync(base.root, { recursive: true, force: true })
  })

  function packAndInstall(root, folder, prefix) {
    const [pack] = JSON.parse(runNpm(root, folder, 'pack', '--json', '--pack-destination', root))
    validatePack(pack, folder)
    const tarball = join(root, pack.filename)
    runNpm(root, root, 'install', '--global', '--prefix', prefix, tarball)
    return tarball
  }

  function prepare() {
    if (base) return base
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-installed-base-')))
    const prefix = join(root, 'install')
    try {
      const tarball = packAndInstall(root, source, prefix)
      base = { root, prefix, tarball }
      return base
    } catch (error) {
      rmSync(root, { recursive: true, force: true })
      throw error
    }
  }

  function installedCrew(t) {
    const pristine = prepare()
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'crew-installed-test-')))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const prefix = join(root, 'install')
    cpSync(pristine.prefix, prefix, { recursive: true, verbatimSymlinks: true })
    const cli = join(prefix, 'bin/crew')
    const run = (cwd, ...args) => execFileSync(cli, args, { cwd, encoding: 'utf8', stdio: 'pipe' })
    return {
      root,
      prefix,
      cli,
      run,
      install: folder => packAndInstall(root, folder, prefix),
      npm: (...args) => runNpm(root, ...args),
      tarball: pristine.tarball,
    }
  }
  return installedCrew
}
