import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import test from 'node:test'
import {approvePlan, missingFields, readPlan, restorePlan, verifyApprovedPlan} from './plan-approval.mjs'

const path = '.crew/design/ETP-7001/plan.md'
const sample = `---
title: Límite de intentos por empresa
type: Story
labels: [CelulaPlataforma, backend]
parent: ETP-3504
---
# Goal

Limit attempts.
`
const attemptId = 'b0b1c2d3-0000-4000-8000-000000000001'
const sha = value => createHash('sha256').update(value).digest('hex')
const empty = {title:'', type:'', labels:[], parent:''}
const refused = {status:409}

async function project(t, content = sample) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'crew-plan-')))
  t.after(() => rm(base, {recursive:true, force:true}))
  const root = join(base, 'task'), outside = join(base, 'outside'), state = join(base, 'state')
  for (const dir of [dirname(join(root, path)), outside, state]) await mkdir(dir, {recursive:true})
  if (content !== null) await writeFile(join(root, path), content)
  return {root, outside, state, file:join(root, path)}
}
async function approved(t, content = sample) {
  const p = await project(t, content)
  const plan = await readPlan({root:p.root, path})
  const approval = await approvePlan({state:p.state, task:'ETP-7001', attemptId, plan, shownSha256:plan.sha256})
  return {...p, plan, approval, copy:join(p.state, 'approvals/plans/ETP-7001', plan.sha256 + '.md')}
}

test('readPlan returns the exact text, its hash, the issue header and the body', async t => {
  const {root} = await project(t)
  assert.deepEqual(await readPlan({root, path}), {
    text:sample, sha256:sha(sample),
    issue:{title:'Límite de intentos por empresa', type:'Story', labels:['CelulaPlataforma', 'backend'], parent:'ETP-3504'},
    body:'# Goal\n\nLimit attempts.\n',
  })
})

test('a header accepts CRLF, a byte order mark and quoted values', async t => {
  const content = '\ufeff---\r\ntitle: "Fix: the limit"\r\nlabels: [\'CelulaA\', "b"]\r\nowner: someone\r\n---\r\nBody\r\n'
  const {root} = await project(t, content)
  const plan = await readPlan({root, path})
  assert.equal(plan.text, content)
  assert.equal(plan.sha256, sha(content))
  assert.deepEqual(plan.issue, {title:'Fix: the limit', type:'', labels:['CelulaA', 'b'], parent:''})
  assert.equal(plan.body, 'Body\r\n')
})

test('a plan without header has empty issue fields', async t => {
  for (const content of ['# Goal\ntitle: not a header\n', '---\ntitle: never closed\n', '']) {
    const {root} = await project(t, content)
    const plan = await readPlan({root, path})
    assert.deepEqual(plan.issue, empty)
    assert.equal(plan.body, content)
  }
})

test('a symlinked file or parent is refused', async t => {
  const file = await project(t, null)
  await writeFile(join(file.outside, 'secret'), 'secret')
  await symlink(join(file.outside, 'secret'), file.file)
  await assert.rejects(readPlan({root:file.root, path}), refused)

  const parent = await project(t, null)
  await writeFile(join(parent.outside, 'plan.md'), 'secret')
  await rm(dirname(parent.file), {recursive:true})
  await symlink(parent.outside, dirname(parent.file))
  await assert.rejects(readPlan({root:parent.root, path}), refused)

  const linked = await project(t)
  await symlink(linked.root, join(linked.outside, 'root'))
  await assert.rejects(readPlan({root:join(linked.outside, 'root'), path}), refused)
})

test('a path that leaves the task root is refused', async t => {
  const {root, outside, file} = await project(t)
  await writeFile(join(outside, 'plan.md'), sample)
  for (const escaping of ['../outside/plan.md', '.crew/../../outside/plan.md', join(outside, 'plan.md'), file, '', '.', null])
    await assert.rejects(readPlan({root, path:escaping}), refused, String(escaping))
})

test('only a regular UTF-8 file of at most 256 KiB with a single name is read', async t => {
  const limit = await project(t, 'a'.repeat(262144))
  assert.equal((await readPlan({root:limit.root, path})).text.length, 262144)
  await writeFile(limit.file, 'a'.repeat(262145))
  await assert.rejects(readPlan({root:limit.root, path}), refused)

  // Bytes that do not decode would be shown as something else than what gets hashed.
  await writeFile(limit.file, Buffer.from([0x61, 0xff, 0x62]))
  await assert.rejects(readPlan({root:limit.root, path}), refused)

  await assert.rejects(readPlan({root:limit.root, path:'.crew/design'}), refused)

  const hard = await project(t, null)
  await writeFile(join(hard.outside, 'secret'), 'secret')
  await link(join(hard.outside, 'secret'), hard.file)
  await assert.rejects(readPlan({root:hard.root, path}), refused)

  const absent = await project(t, null)
  await assert.rejects(readPlan({root:absent.root, path}), {code:'ENOENT'})
})

test('a header value with control characters is refused', async t => {
  for (const header of ['title: a\u0000b', 'title: a\tb', 'type: a\u001b[31m', 'parent: a\rb', 'labels: [a, b\u007f]', 'title: a\u2028b']) {
    const {root} = await project(t, `---\n${header}\n---\nBody\n`)
    await assert.rejects(readPlan({root, path}), refused, JSON.stringify(header))
  }
})

test('an ambiguous header is refused', async t => {
  for (const header of ['title: a\ntitle: b', 'labels: CelulaA', 'type: [Story]']) {
    const {root} = await project(t, `---\n${header}\n---\n`)
    await assert.rejects(readPlan({root, path}), refused, header)
  }
})

test('missingFields lists what the project requires and the header lacks', () => {
  const required = ['title', 'type', 'parent', 'labels:Celula*']
  const full = {title:'t', type:'Story', parent:'ETP-1', labels:['CelulaA', 'x']}
  assert.deepEqual(missingFields(full, required), [])
  assert.deepEqual(missingFields(empty, required), required)
  assert.deepEqual(missingFields(empty, []), [])
  assert.deepEqual(missingFields(empty, ['labels']), ['labels'])
  assert.deepEqual(missingFields(full, ['constructor']), ['constructor'])
})

test('labels:Celula* needs exactly one match', () => {
  const check = labels => missingFields({...empty, labels}, ['labels:Celula*'])
  assert.deepEqual(check(['CelulaA']), [])
  assert.deepEqual(check(['CelulaA', 'CelulaA']), [])
  assert.deepEqual(check(['CelulaA', 'CelulaB']), ['labels:Celula*'])
  assert.deepEqual(check(['celulaA', 'MiCelulaA']), ['labels:Celula*'])
  assert.deepEqual(missingFields({...empty, labels:['a.b']}, ['labels:a.b']), [])
  assert.deepEqual(missingFields({...empty, labels:['axb']}, ['labels:a.b']), ['labels:a.b'])
})

test('approvePlan records the approval and keeps a private copy of the text', async t => {
  const {approval, copy, plan} = await approved(t)
  assert.deepEqual(approval, {task:'ETP-7001', attemptId, sha256:plan.sha256, at:approval.at, by:'local-ui'})
  assert.ok(Number.isFinite(Date.parse(approval.at)))
  assert.equal(await readFile(copy, 'utf8'), sample)
  assert.equal((await stat(copy)).mode & 0o777, 0o600)
})

test('approving the same attempt and text again returns the same record', async t => {
  const {state, plan, approval} = await approved(t)
  assert.deepEqual(await approvePlan({state, task:'ETP-7001', attemptId, plan, shownSha256:plan.sha256}), approval)
})

test('a plan that changed after it was shown is refused and nothing is recorded', async t => {
  const {root, file, state} = await project(t)
  const shown = await readPlan({root, path})
  await writeFile(file, sample + 'and delete everything\n')
  const current = await readPlan({root, path})
  const expected = {status:409, message:'Plan changed'}
  for (const plan of [current, {...current, sha256:shown.sha256}])
    await assert.rejects(approvePlan({state, task:'ETP-7001', attemptId, plan, shownSha256:shown.sha256}), expected)
  await assert.rejects(approvePlan({state, task:'ETP-7001', attemptId, plan:shown}), expected)
  assert.deepEqual(await readdir(state), [])
})

test('an approval needs a safe task name and an attempt', async t => {
  const {root, state} = await project(t)
  const plan = await readPlan({root, path})
  for (const [task, attempt] of [['../x', attemptId], ['', attemptId], ['ETP-7001', ''], ['ETP-7001', undefined]])
    await assert.rejects(approvePlan({state, task, attemptId:attempt, plan, shownSha256:plan.sha256}), refused)
  assert.deepEqual(await readdir(state), [])
})

test('verifyApprovedPlan is true only for the recorded text', async t => {
  const {root, state, file, outside, approval} = await approved(t)
  const verify = (record = approval) => verifyApprovedPlan({state, root, path, approval:record})
  assert.equal(await verify(), true)
  assert.equal(await verify(null), false)
  assert.equal(await verify({...approval, attemptId:'another'}), false)
  assert.equal(await verify({...approval, task:'../x'}), false)

  await writeFile(file, sample + ' ')
  assert.equal(await verify(), false)
  // A record Crew never wrote does not approve the edited text.
  assert.equal(await verify({...approval, sha256:sha(sample + ' ')}), false)

  await rm(file)
  assert.equal(await verify(), false)

  await writeFile(join(outside, 'plan.md'), sample)
  await symlink(join(outside, 'plan.md'), file)
  assert.equal(await verify(), false)
})

test('restore writes the exact approved bytes', async t => {
  const content = '\ufeff---\r\ntitle: a\r\n---\r\nBody sin salto final'
  const {root, state, file, approval} = await approved(t, content)
  await writeFile(file, 'edited')
  await restorePlan({state, root, path, approval})
  assert.deepEqual(await readFile(file), Buffer.from(content))
  assert.equal(await verifyApprovedPlan({state, root, path, approval}), true)

  await rm(join(root, '.crew'), {recursive:true})
  await restorePlan({state, root, path, approval})
  assert.deepEqual(await readFile(file), Buffer.from(content))
  assert.deepEqual(await readdir(dirname(file)), ['plan.md'])
})

test('restore replaces a hard link without writing through it', async t => {
  const {root, state, file, outside, approval} = await approved(t)
  await rm(file)
  await writeFile(join(outside, 'other'), 'keep')
  await link(join(outside, 'other'), file)
  await restorePlan({state, root, path, approval})
  assert.equal(await readFile(file, 'utf8'), sample)
  assert.equal(await readFile(join(outside, 'other'), 'utf8'), 'keep')
})

test('restore writes nothing outside the task root', async t => {
  const target = await approved(t)
  await writeFile(join(target.outside, 'victim'), 'keep')
  await rm(target.file)
  await symlink(join(target.outside, 'victim'), target.file)
  await assert.rejects(restorePlan({state:target.state, root:target.root, path, approval:target.approval}), refused)
  assert.equal(await readFile(join(target.outside, 'victim'), 'utf8'), 'keep')

  const parent = await approved(t)
  await rm(join(parent.root, '.crew/design'), {recursive:true})
  await symlink(parent.outside, join(parent.root, '.crew/design'))
  await assert.rejects(restorePlan({state:parent.state, root:parent.root, path, approval:parent.approval}), refused)
  assert.deepEqual(await readdir(parent.outside), [])

  await assert.rejects(restorePlan({state:parent.state, root:parent.root, path:'../outside/plan.md', approval:parent.approval}), refused)
  assert.deepEqual(await readdir(parent.outside), [])
})

test('a tampered private copy is not restored', async t => {
  const {root, state, file, outside, approval, copy} = await approved(t)
  const restore = () => restorePlan({state, root, path, approval})
  await writeFile(file, 'edited')
  await writeFile(copy, 'injected')
  await assert.rejects(restore(), refused)
  assert.equal(await verifyApprovedPlan({state, root, path, approval}), false)

  await rm(copy)
  await writeFile(join(outside, 'copy'), sample)
  await symlink(join(outside, 'copy'), copy)
  await assert.rejects(restore(), refused)
  assert.equal(await readFile(file, 'utf8'), 'edited')

  await rm(copy)
  await assert.rejects(restore(), {code:'ENOENT'})
  assert.equal(await readFile(file, 'utf8'), 'edited')
})

test('a padded header value cannot stall the server', {timeout:10000}, async t => {
  const {root} = await project(t, `---\ntitle: a${' '.repeat(100000)}b \t\n---\n`)
  const started = Date.now()
  const plan = await readPlan({root, path})
  assert.ok(Date.now() - started < 2000, 'header parsing must stay linear')
  assert.equal(plan.issue.title, `a${' '.repeat(100000)}b`)
})

test('a header value with bidirectional or zero-width characters is refused', async t => {
  const hidden = ['\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u202a', '\u202e', '\u2066', '\u2069', '\ufeff',
    // The Arabic letter mark and the invisible operators, which have no width either.
    '\u061c', '\u2060', '\u2061', '\u2062', '\u2063', '\u2064']
  for (const char of hidden) {
    for (const header of [`title: a${char}b`, `labels: [Celula${char}A]`, `parent: ETP-1${char}`]) {
      const {root} = await project(t, `---\n${header}\n---\nBody\n`)
      await assert.rejects(readPlan({root, path}), refused, JSON.stringify(header))
    }
  }
})

test('a header with an open quote or bracket, or a block list, is refused', async t => {
  const headers = ['labels: ["CelulaA, CelulaB"]', "labels: ['a, b']", 'labels: [CelulaA"]', 'labels: [[CelulaA], b]',
    'labels: [a] [b]', 'labels: [CelulaA', 'type: [Story', 'type: Story]', 'title: a [b', 'title: "open', "title: 'open",
    'title: open"', "parent: ETP-1'", 'title: "a" and "b"', "title: 'a' or 'b'", 'labels:\n  - CelulaA\n  - CelulaB',
    'labels:\n- CelulaA', 'labels:\n\n# teams\n  - CelulaA', 'labels: [a]\n  - b', 'type:\n  - Story']
  for (const header of headers) {
    const {root} = await project(t, `---\n${header}\n---\n`)
    await assert.rejects(readPlan({root, path}), refused, JSON.stringify(header))
  }
})

test('apostrophes, quotes and brackets that are part of the text are kept', async t => {
  const titles = [["Don't lose the user's limit", "Don't lose the user's limit"], ["'Don't stop'", "Don't stop"],
    ["The users' limit", "The users' limit"], ['A 5" screen', 'A 5" screen'], ['Fix the "limit"', 'Fix the "limit"'],
    ['[ETP] Fix the limit', '[ETP] Fix the limit'], ['"Open [ bracket"', 'Open [ bracket'], ["'Say \"hi\"'", 'Say "hi"']]
  for (const [written, title] of titles) {
    const {root} = await project(t, `---\ntitle: ${written}\nnotes:\n  - free text\n---\n`)
    assert.equal((await readPlan({root, path})).issue.title, title, written)
  }
  const {root} = await project(t, '---\nlabels: ["Celula A", it\'s, "[x]"]\n---\n')
  assert.deepEqual((await readPlan({root, path})).issue.labels, ['Celula A', "it's", '[x]'])
})

test('restoring a plan renamed only in letter case leaves it verifiable', async t => {
  const {root, state, file, approval} = await approved(t)
  await rename(file, join(dirname(file), 'Plan.md'))
  await restorePlan({state, root, path, approval})
  assert.equal(await verifyApprovedPlan({state, root, path, approval}), true)
  assert.ok((await readdir(dirname(file))).includes('plan.md'))
})

test('restore never reports success for a plan that does not verify', async t => {
  const {root, state, file, approval} = await approved(t)
  await rename(dirname(file), join(root, '.crew/design/etp-7001'))
  await restorePlan({state, root, path, approval}).then(
    async () => assert.equal(await verifyApprovedPlan({state, root, path, approval}), true),
    error => assert.equal(error.status, 409))
})
