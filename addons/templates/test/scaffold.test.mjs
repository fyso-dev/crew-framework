import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const addonDir = path.resolve(import.meta.dirname, '..')
const cli = path.join(addonDir, 'scaffold.mjs')

async function withWorkspace(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'crew-template-scaffold-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function invoke(dir, design, output = path.join(dir, 'generated.mjs')) {
  const designPath = path.join(dir, 'design.json')
  await writeFile(designPath, typeof design === 'string' ? design : JSON.stringify(design))
  return runCli(designPath, output)
}

function runCli(designPath, output) {
  const result = spawnSync(process.execPath, [cli, designPath, output], { encoding: 'utf8' })
  return { ...result, output }
}

function assertSuccess(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout)
}

function fillStub(source, helper, expression) {
  const marker = `throw new Error('TODO: ${helper}')`
  assert.equal(source.split(marker).length - 1, 1, `expected one ${helper} stub`)
  return source.replace(marker, `return ${expression}`)
}

test('adapter generation deduplicates valid decoded rows and keeps input order', async () => {
  await withWorkspace(async dir => {
    const output = path.join(dir, 'adapter.mjs')
    const designPath = path.join(addonDir, 'examples/tickets/design.json')
    assertSuccess(runCli(designPath, output))
    let source = await readFile(output, 'utf8')
    const unfinished = await import(`${pathToFileURL(output).href}?test=adapter-before`)
    assert.throws(() => unfinished.readTickets([{}]), /TODO: decode/)
    source = fillStub(source, 'decode', `row && typeof row.id === 'string' && typeof row.title === 'string' ? { id: row.id, title: row.title } : null`)
    await writeFile(output, source)
    const { readTickets } = await import(`${pathToFileURL(output).href}?test=adapter`)

    assert.deepEqual(readTickets([
      { id: 'a', title: 'first' },
      { id: 'bad', title: 1 },
      { id: 'b', title: 'second' },
      { id: 'a', title: 'duplicate' },
    ]), [
      { id: 'a', title: 'first' },
      { id: 'b', title: 'second' },
    ])
    assert.deepEqual(readTickets(null), [])
    assert.deepEqual(readTickets({}), [])
  })
})

test('counter generation initializes buckets, counts classified rows, and ignores unknown values', async () => {
  await withWorkspace(async dir => {
    const output = path.join(dir, 'counter.mjs')
    const designPath = path.join(addonDir, 'examples/runs/design.json')
    assertSuccess(runCli(designPath, output))
    let source = await readFile(output, 'utf8')
    const unfinished = await import(`${pathToFileURL(output).href}?test=counter-before`)
    assert.throws(() => unfinished.summarizeRuns([{}]), /TODO: classify/)
    source = fillStub(source, 'classify', 'row?.status ?? null')
    await writeFile(output, source)
    const { summarizeRuns } = await import(`${pathToFileURL(output).href}?test=counter`)

    assert.deepEqual(summarizeRuns([
      { status: 'running' },
      { status: 'pending' },
      { status: ['done'] },
      { status: 'constructor' },
      { status: 'unknown' },
      { status: 'running' },
      null,
    ]), { pending: 1, running: 2, done: 0 })
    assert.deepEqual(summarizeRuns('not an array'), { pending: 0, running: 0, done: 0 })
  })
})

test('help is available in Spanish', () => {
  const result = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /plantilla|diseño|salida/i)
})

test('rejects invalid designs without creating output', async () => {
  await withWorkspace(async dir => {
    const invalid = [
      { template: 'missing', name: 'readTickets' },
      { template: 'adapter', name: 'ReadTickets' },
      { template: 'adapter', name: 'class' },
      { template: 'adapter', name: 'decode' },
      { template: 'adapter', name: 'then' },
      { template: 'adapter', name: 'readTickets', extra: true },
      { template: 'adapter', name: 'readTickets;process.exit()' },
      { template: 'adapter', name: 'readTickets', buckets: ['pending'] },
      { template: 'counter', name: 'summarizeRuns', buckets: ['pending', 'pending'] },
      { template: 'counter', name: 'summarizeRuns', buckets: ['x\'); throw new Error(1); //'] },
      { template: 'counter', name: 'summarizeRuns', buckets: [] },
    ]

    for (const [index, design] of invalid.entries()) {
      const output = path.join(dir, `invalid-${index}.mjs`)
      const result = await invoke(dir, design, output)
      assert.notEqual(result.status, 0, JSON.stringify(design))
      await assert.rejects(readFile(output))
    }

    const malformedOutput = path.join(dir, 'malformed.mjs')
    const malformed = await invoke(dir, '{ invalid json', malformedOutput)
    assert.notEqual(malformed.status, 0)
    await assert.rejects(readFile(malformedOutput))
  })
})

test('requires a .mjs output and never overwrites an existing file', async () => {
  await withWorkspace(async dir => {
    const design = { template: 'adapter', name: 'readTickets' }
    const wrongExtension = await invoke(dir, design, path.join(dir, 'generated.js'))
    assert.notEqual(wrongExtension.status, 0)
    await assert.rejects(readFile(wrongExtension.output))

    const output = path.join(dir, 'existing.mjs')
    await writeFile(output, 'keep me')
    const result = await invoke(dir, design, output)
    assert.notEqual(result.status, 0)
    assert.equal(await readFile(output, 'utf8'), 'keep me')
  })
})
