import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync, symlinkSync, linkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter as pathDelimiter, join } from 'node:path'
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

function installedCrew(t) {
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
  return { root, prefix, cli, run, install }
}

test('a packed release isolates project histories and carries a reviewed core change to another team', t => {
  const { root, prefix, run, install } = installedCrew(t)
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

test('installed evolve recovers an opted-in candidate without launching a second turn', t => {
  const { root, cli, run } = installedCrew(t)
  const bin = join(root, 'stub')
  mkdirSync(bin)
  writeFileSync(join(bin, 'codex'), `#!/usr/bin/env node
const fs = require('node:fs')
const env = process.env
fs.appendFileSync(env.CALLS, 'called\\n')
fs.writeFileSync(env.PROMPT, fs.readFileSync(0))
if (env.SUMMARY_FILE) fs.writeFileSync(env.SUMMARY_FILE, env.SUMMARY_TEXT)
console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: env.OUTCOME}}))
console.log(JSON.stringify({type: 'turn.completed'}))
`, { mode: 0o755 })
  for (const status of ['verified', 'complete']) {
    const state = join(root, 'state-' + status)
    const cwd = join(root, 'workspace-' + status)
    mkdirSync(state)
    mkdirSync(cwd)
    run(cwd, 'init', '--state-root', state, 'Verify proposal recovery')
    const privateState = join(state, '.crew')
    writeFileSync(join(privateState, 'goal.md'), 'Verify proposal recovery')
    const tasks = join(privateState, 'history/tasks.jsonl')
    const calls = join(root, status + '-calls')
    const prompt = join(root, status + '-prompt')
    const destination = join(cwd, 'chosen summary.md')
    const candidate = { status, outcome: 'RAW_TASK', evidence: 'RAW_EVIDENCE', next: 'Review',
      blocker: null, lesson: { scope: 'candidate', text: 'RAW_LESSON' } }
    const unsafeText = 'UNSAFE_SUMMARY fixture@example.test'
    const evolve = (args, extra = {}) => spawnSync(cli, ['evolve', '--state-root', state, ...args], {
      cwd, encoding: 'utf8',
      env: { ...process.env, PATH: bin + pathDelimiter + process.env.PATH, CREW_SESSION: 'proposal-test',
        CREW_AGENT: 'Stub', CREW_MODEL: 'fixture', CREW_EVOLVING: '', CALLS: calls, PROMPT: prompt,
        OUTCOME: JSON.stringify(candidate), ...extra },
    })
    const option = ['--contribute', 'chosen summary.md']
    const privateAlias = join(cwd, 'state-alias')
    symlinkSync(privateState, privateAlias)
    for (const unsafe of [join(root, 'outside.md'), 'state-alias/summary.md', 'state-alias/../summary.md']) {
      assert.equal(evolve(['--contribute', unsafe]).status, 1)
    }
    assert.equal(existsSync(calls), false)
    const failed = evolve(option, { SUMMARY_FILE: destination, SUMMARY_TEXT: unsafeText })
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /proposal.*pending/i)
    assert.doesNotMatch(failed.stdout + failed.stderr, /RAW_|UNSAFE_SUMMARY|fixture@example/)
    assert.ok(read(prompt).includes(JSON.stringify('chosen summary.md')))
    assert.doesNotMatch(read(prompt), /UNSAFE_SUMMARY|RAW_EVIDENCE|RAW_LESSON/)
    const originalHistory = read(tasks)
    const record = JSON.parse(originalHistory)
    assert.equal(record.status, 'resolved')
    assert.equal(record.evolution.contribute, true)
    const proposals = join(privateState, 'proposals')
    assert.equal(existsSync(proposals), false)
    if (status === 'complete') {
      assert.equal(evolve([]).status, 0)
      assert.equal(existsSync(proposals), false)
    }
    writeFileSync(destination, 'Prepared summary for independent review.')
    const recovery = evolve(option)
    assert.equal(recovery.status, 0, recovery.stderr)
    const draft = join(proposals, record.id + '.md')
    const draftContent = read(draft)
    assert.match(draftContent, /Prepared summary for independent review/)
    assert.match(draftContent, /Required before sharing/)
    assert.doesNotMatch(draftContent + read(join(privateState, 'live.log')), /RAW_|UNSAFE_SUMMARY/)
    assert.equal(evolve(option).status, 0)
    const outsideLink = join(cwd, 'draft-alias')
    linkSync(draft, outsideLink)
    assert.equal(evolve(option).status, 1, 'An unrelated hard link cannot be reused')
    assert.equal(read(outsideLink), draftContent)
    rmSync(outsideLink)
    const interruptedStage = join(proposals, '.draft-' + record.id + '-interrupted')
    mkdirSync(interruptedStage, { mode: 0o700 })
    linkSync(draft, join(interruptedStage, 'proposal.md'))
    assert.equal(evolve(option).status, 0, 'An interrupted private install can be recovered')
    assert.equal(existsSync(interruptedStage), false)
    assert.throws(() => run(cwd, 'contribute', '--state-root', state, record.id, destination), /already exists/)
    writeFileSync(destination, 'A different summary')
    assert.equal(evolve(option).status, 1)
    assert.equal(read(draft), draftContent)
    assert.deepEqual(readdirSync(proposals), [record.id + '.md'])
    assert.equal(read(calls), 'called\n')
    assert.equal(read(tasks), originalHistory)
    if (status === 'verified') {
      const next = { ...candidate, status: 'complete', lesson: null }
      assert.equal(evolve([], { OUTCOME: JSON.stringify(next) }).status, 0)
      assert.equal(read(calls), 'called\ncalled\n')
      assert.deepEqual(readdirSync(proposals), [record.id + '.md'])
    }
    const freshName = 'fresh summary.md'
    const freshDestination = join(cwd, freshName)
    assert.equal(existsSync(freshDestination), false)
    const fresh = evolve(['--contribute', freshName], { CREW_SESSION: 'other-session',
      SUMMARY_FILE: freshDestination, SUMMARY_TEXT: 'A safe summary prepared during the turn.' })
    assert.equal(fresh.status, 0, fresh.stderr)
    assert.ok(read(prompt).includes(JSON.stringify(freshName)))
    assert.equal(read(freshDestination), 'A safe summary prepared during the turn.')
    const freshRecord = JSON.parse(read(tasks).trimEnd().split('\n').at(-1))
    assert.match(read(join(proposals, freshRecord.id + '.md')), /A safe summary prepared during the turn/)
    assert.equal(readdirSync(proposals).length, 2)
    assert.equal(evolve([], { CREW_SESSION: 'ordinary' }).status, 0)
    assert.equal(readdirSync(proposals).length, 2)
    for (const [session, result] of [
      ['local-only', { ...candidate, lesson: { scope: 'local', text: 'Local lesson' } }],
      ['blocked', { ...candidate, status: 'blocked', blocker: 'test-blocker', lesson: null }],
    ]) {
      assert.equal(evolve(option, { CREW_SESSION: session, OUTCOME: JSON.stringify(result) }).status,
        session === 'blocked' ? 2 : 0)
      assert.equal(readdirSync(proposals).length, 2)
    }
    writeFileSync(join(privateState, 'goal.md'), 'Verify a different goal')
    assert.equal(evolve(option).status, 0)
    assert.equal(readdirSync(proposals).length, 3)
    const hardlink = join(cwd, 'history-alias')
    linkSync(tasks, hardlink)
    assert.equal(evolve(['--contribute', 'history-alias']).status, 1)
  }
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
