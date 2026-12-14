import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(file, 'utf8')

test('the documented release inventory check rejects defective manifests', t => {
  const root = mkdtempSync(join(tmpdir(), 'crew-checksums-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const skill = read(join(source, 'skills/validate-release.md'))
  const example = skill.match(/^## Optional checksum and inventory check\n[\s\S]*?^```sh\n([\s\S]*?)^```$/m)?.[1]
  assert.ok(example, 'The inventory check must include a runnable shell example')

  function manifestRow(file, contents, marker = ' ') {
    writeFileSync(join(root, file), contents)
    return createHash('sha256').update(contents).digest('hex') + ' ' + marker + file
  }

  const tar = manifestRow('release.tar.gz', 'tar fixture')
  const zip = manifestRow('release.zip', 'zip fixture', '*')
  const extra = manifestRow('extra.txt', 'unexpected fixture')
  const badDigest = '0'.repeat(64) + tar.slice(64)
  const cases = [
    { name: 'clean', rows: [tar, zip] },
    { name: 'digest mismatch', rows: [badDigest, zip], error: /Checksum mismatch: release\.tar\.gz/ },
    { name: 'malformed row', rows: [tar, zip, 'invalid row'], error: /Malformed checksum row 3/ },
    { name: 'missing row', rows: [tar], error: /Missing manifest entry: release\.zip/ },
    { name: 'duplicate row', rows: [tar, tar], error: /Duplicate manifest entry: release\.tar\.gz/ },
    { name: 'unexpected row', rows: [tar, zip, extra], error: /Unexpected manifest entry: extra\.txt/ },
  ]
  for (const { name, rows, error } of cases) {
    writeFileSync(join(root, 'SHA256SUMS'), rows.join('\n') + '\n')
    const result = spawnSync('sh', [], { cwd: root, input: example, encoding: 'utf8' })
    assert.ifError(result.error)
    assert.equal(result.status, error ? 1 : 0, `${name}: ${result.stderr}`)
    if (error) assert.match(result.stderr, error, name)
    else assert.equal(result.stdout.trim(), 'Checksums and release inventory verified')
  }
})

test('a packed release isolates project histories and carries a reviewed core change to another team', t => {
  const root = mkdtempSync(join(tmpdir(), 'crew-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prefix = join(root, 'install')
  const cli = join(prefix, 'bin/crew')
  function npm(cwd, ...args) {
    return execFileSync('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd, encoding: 'utf8', env: { ...process.env, npm_config_cache: join(root, 'cache') }
    })
  }
  function install(folder) {
    const [pack] = JSON.parse(npm(folder, 'pack', '--json', '--pack-destination', root))
    assert.equal(pack.version, read(join(folder, 'VERSION')).trim())
    assert.ok(pack.files.every(f => !f.path.startsWith('.crew/') && !f.path.endsWith('.log')))
    npm(root, 'install', '--global', '--prefix', prefix, join(root, pack.filename))
  }
  install(source)
  const run = (cwd, ...args) => execFileSync(cli, args, { cwd, encoding: 'utf8', stdio: 'pipe' })
  const first = join(root, 'crew-dev')
  const second = join(root, 'crew-qa')
  for (const cwd of [first, second]) {
    mkdirSync(cwd)
    run(cwd, 'init', 'Verify Crew releases')
    assert.ok(JSON.parse(run(cwd, 'status')).compatible)
    for (const folder of ['agents','skills','history','knowledge']) assert.ok(existsSync(join(cwd, '.crew', folder)))
  }
  const task = { id: 'A1', task: 'private-task', status: 'resolved', evidence: 'private-path',
    agents: { Luna: null }, lesson: { scope: 'candidate', text: 'private-text' }, reuses: [] }
  const history = join(first, '.crew/history/tasks.jsonl')
  const original = JSON.stringify(task) + '\n'
  writeFileSync(history, original)
  assert.match(run(first, 'report'), /private-task/)
  assert.doesNotMatch(run(second, 'report'), /private-task/)
  assert.match(run(second, 'report', '--state-root', '../crew-dev'), /private-task/)
  const codeCwd = run(first, 'run', '--state-root', '.', '--cwd', '../crew-qa', 'cwd',
    process.execPath, '-e', 'console.log(require("node:path").basename(process.cwd()))')
  assert.equal(codeCwd.trim(), 'crew-qa')
  const summary = 'Check the release archive for local history before installation.'
  writeFileSync(join(first, 'summary.md'), summary)
  const proposalPath = run(first, 'contribute', 'A1', 'summary.md').trim()
  assert.equal(proposalPath, '.crew/proposals/A1.md')
  const proposal = read(join(first, proposalPath))
  assert.match(proposal, /Required before sharing/)
  assert.doesNotMatch(proposal, /private-task|private-path|private-text/)
  const proposedSummary = proposal.match(/^# Contribution proposal\s*\n+([\s\S]*?)\n\n## Required before sharing/m)?.[1]?.trim()
  assert.equal(proposedSummary, summary)
  // Simulate an accepted change in an isolated copy of the package, never in the source checkout.
  const candidate = join(prefix, 'lib/node_modules/@fyso-dev/crew-framework')
  const manifest = JSON.parse(read(join(candidate, 'package.json')))
  const next = manifest.version.split('.')
  next[2] = String(Number(next[2]) + 1)
  manifest.version = next.join('.')
  writeFileSync(join(candidate, 'VERSION'), manifest.version)
  writeFileSync(join(candidate, 'package.json'), JSON.stringify(manifest))
  const rule = join(candidate, 'core/learning.md')
  writeFileSync(rule, read(rule) + '\n' + proposedSummary + '\n')
  install(candidate)
  assert.equal(JSON.parse(run(second, 'status')).compatible, false)
  assert.throws(() => run(second, 'report'))
  run(second, 'update')
  assert.equal(JSON.parse(run(second, 'status')).framework, manifest.version)
  assert.ok(read(rule).includes(proposedSummary))
  assert.doesNotMatch(read(rule), /private-text/)
  assert.equal(read(history), original)
  assert.equal(JSON.parse(run(first, 'status')).compatible, false)
  run(second, 'update', '--state-root', '../crew-dev')
  assert.equal(JSON.parse(run(first, 'status')).framework, manifest.version)
  assert.equal(read(history), original)
})

test('a fresh source checkout can initialize and run with its tracked framework pin', t => {
  const checkout = mkdtempSync(join(tmpdir(), 'crew-source-'))
  t.after(() => rmSync(checkout, { recursive: true, force: true }))
  for (const entry of ['crew.mjs', 'VERSION', 'core', 'tools']) {
    cpSync(join(source, entry), join(checkout, entry), { recursive: true })
  }
  mkdirSync(join(checkout, '.crew'))
  cpSync(join(source, '.crew/config.json'), join(checkout, '.crew/config.json'))
  const run = (...args) => execFileSync(process.execPath, ['crew.mjs', ...args], {
    cwd: checkout, encoding: 'utf8', stdio: 'pipe',
  })
  run('init')
  const status = JSON.parse(run('status'))
  assert.equal(status.framework, read(join(checkout, 'VERSION')).trim())
  assert.equal(status.compatible, true)
  assert.equal(run('run', 'smoke', process.execPath, '-e', 'console.log("ready")'), 'ready\n')
})
