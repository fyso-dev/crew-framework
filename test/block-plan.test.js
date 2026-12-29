import assert from 'node:assert/strict'
import test from 'node:test'
import { parseBlockPlan, resolveBlockPlan, resolveBlocksPolicy } from '../src/block-plan.js'

const MARK = 'zz-secret-marker'
const INVALID = 'El plan de bloques es inválido'

function freeze(value) {
  if (value && typeof value === 'object') Object.values(value).forEach(freeze)
  return Object.freeze(value)
}

const policy = freeze({ maxWorkers: 2, maxLaunches: 8, checks: { unit: ['node', '--test'] } })

function block(id, changes = {}) {
  return { id, goal: `Build ${id}`, files: [`src/${id}.js`], criteria: [1], needs: [], checks: ['unit'], ...changes }
}

function resolve(blocks, { integration = [], files, criteria = ['one'], maxLaunches = 8 } = {}) {
  return resolveBlockPlan(freeze({ blocks, integration }), freeze({
    files: files ?? blocks.flatMap(item => item.files),
    criteria,
    policy: { ...policy, maxLaunches }
  }))
}

function rejects(run, reason) {
  assert.throws(run, error => {
    assert.equal(error.message, `${INVALID}: ${reason}`)
    assert.ok(!error.message.includes(MARK))
    return true
  })
}

test('policy applies the default and returns a deep copy', () => {
  const input = freeze({ maxLaunches: 2, checks: { unit: ['node', ''] } })
  const result = resolveBlocksPolicy(input)
  assert.deepEqual(result, { maxWorkers: 2, maxLaunches: 2, checks: { unit: ['node', ''] } })
  assert.notEqual(result.checks, input.checks)
  assert.notEqual(result.checks.unit, input.checks.unit)
  assert.equal(resolveBlocksPolicy({ ...input, maxWorkers: 1, maxLaunches: 20 }).maxWorkers, 1)
  assert.ok(resolveBlocksPolicy({ ...input, checks: { ['a'.repeat(32)]: ['x'] } }))
})

test('policy rejects invalid values without echoing them', () => {
  const valid = { maxLaunches: 4, checks: { unit: ['node'] } }
  const invalid = [
    undefined, null, [], MARK,
    { ...valid, [MARK]: 1 },
    ...[0, 3, '2', null].map(maxWorkers => ({ ...valid, maxWorkers })),
    ...[undefined, 1, 21, 2.5, '4'].map(maxLaunches => ({ ...valid, maxLaunches })),
    ...[undefined, {}, [], [['node']]].map(checks => ({ ...valid, checks })),
    ...['Unit', '1a', 'a_b', 'a'.repeat(33), `${MARK}!`].map(name => ({ ...valid, checks: { [name]: ['node'] } })),
    ...[MARK, [], [1], [' '], [''], ['node', `${MARK}\0`]].map(command => ({ ...valid, checks: { unit: command } })),
    // Holes: missing program, missing argument in the middle and at the end.
    ...[Array(1), [, MARK], ['node', , '--test'], ['node', ,]].map(command => ({ ...valid, checks: { unit: command } }))
  ]
  for (const value of invalid) {
    assert.throws(() => resolveBlocksPolicy(freeze(value)), error =>
      error.message.startsWith('workflow.blocks ') && !error.message.includes(MARK))
  }
})

test('parse returns the JSON of the single crew-blocks fence', () => {
  assert.deepEqual(parseBlockPlan('Plan\r\n```crew-blocks\r\n{"blocks": []}\r\n```\r\n'), { blocks: [] })
  assert.deepEqual(parseBlockPlan('  ~~~~ crew-blocks \n[1]\n~~~~~'), [1])
})

test('parse compares the info string exactly and skips nested fences', () => {
  for (const text of [
    '',
    'crew-blocks',
    '```json\n{}\n```',
    '```crew-blocks-v2\n{}\n```',
    '```Crew-Blocks\n{}\n```',
    '```crew-blocks extra\n{}\n```',
    '````md\n```crew-blocks\n{}\n```\n````',
    '    ```crew-blocks\n{}\n    ```'
  ]) assert.equal(parseBlockPlan(text), null, text)
})

test('parse reads fences inside block quotes', () => {
  assert.deepEqual(parseBlockPlan('> ```crew-blocks\n> {"a":\n>1}\n> ```'), { a: 1 })
  assert.deepEqual(parseBlockPlan(' > > ~~~crew-blocks\n> > [1]\n> > ~~~'), [1])
  // Leaving the quote ends the other fence, so the plan after it is top level.
  assert.deepEqual(parseBlockPlan('> ```md\n```crew-blocks\n[2]\n```'), [2])
  assert.equal(parseBlockPlan('````md\n> ```crew-blocks\n> {}\n> ```\n````'), null)
  assert.equal(parseBlockPlan('>     ```crew-blocks\n>     {}'), null)

  const quoted = '> ```crew-blocks\n> {}\n> ```\n'
  for (const text of [
    quoted + '```crew-blocks\n{}\n```',
    '```crew-blocks\n{}\n```\n' + quoted,
    '> ```crew-blocks\n> {}',
    '> ```crew-blocks\n> {}\n```'
  ]) assert.throws(() => parseBlockPlan(text), { message: INVALID }, text)
})

test('parse keeps non-fence whitespace as part of the info string', () => {
  const plan = '```crew-blocks\n{}\n```\n'
  for (const space of ['\u00a0', '\u2003', '\u2028', '\ufeff', '\f']) {
    for (const info of [`crew-blocks${space}`, `${space}crew-blocks`]) {
      const other = `\`\`\`${info}\n[]\n\`\`\`\n`
      assert.equal(parseBlockPlan(other), null)
      assert.deepEqual(parseBlockPlan(other + plan), {})
    }
    // Nor does it close a fence.
    assert.throws(() => parseBlockPlan(`\`\`\`crew-blocks\n{}\n\`\`\`${space}`), { message: INVALID })
  }
  assert.deepEqual(parseBlockPlan('```\tcrew-blocks\t\n{}\n```\t'), {})
})

test('parse rejects several, unclosed and malformed plans', () => {
  const plan = '```crew-blocks\n{}\n```\n'
  for (const text of [
    plan + plan,
    `\`\`\`crew-blocks\n{"a": "${MARK}"}`,
    '````crew-blocks\n{}\n```',
    `\`\`\`crew-blocks\n${MARK}\n\`\`\``,
    '```crew-blocks\n```'
  ]) assert.throws(() => parseBlockPlan(text), { message: INVALID })
})

test('a parallel plan is returned as copies and a missing plan is serial', () => {
  const blocks = freeze([block('a'), block('b', { criteria: [] })])
  const integration = freeze([2])
  const result = resolve(blocks, { integration, criteria: ['one', 'two'] })
  assert.deepEqual(result, { mode: 'parallel', blocks, integration })
  assert.notEqual(result.integration, integration)
  result.blocks.forEach((item, index) => {
    assert.notEqual(item, blocks[index])
    for (const key of ['files', 'criteria', 'needs', 'checks']) assert.notEqual(item[key], blocks[index][key])
  })
  assert.deepEqual(resolveBlockPlan(null, {}), { mode: 'serial', reason: 'No hay un plan de bloques' })
})

test('serial reasons', () => {
  const reason = text => ({ mode: 'serial', reason: text })
  assert.deepEqual(resolve([block('a')]), reason('El plan tiene menos de dos bloques'))
  assert.deepEqual(resolve([block('a'), block('b', { needs: ['a'] }), block('c', { needs: ['b'] })]),
    reason('No hay dos bloques independientes entre sí'))
  assert.deepEqual(resolve([block('a'), block('b'), block('c')], { maxLaunches: 2 }),
    reason('El presupuesto de lanzamientos no alcanza para todos los bloques'))
  assert.equal(resolve([block('a'), block('b')], { maxLaunches: 2 }).mode, 'parallel')
})

test('order is topological and keeps plan order among ready blocks', () => {
  const result = resolve([
    block('d', { needs: ['b'] }), block('c'), block('b', { needs: ['a'] }), block('a'), block('e')
  ])
  assert.deepEqual(result.blocks.map(item => item.id), ['c', 'a', 'b', 'd', 'e'])
})

test('rejects invalid shapes and references', () => {
  const context = freeze({ files: ['src/a.js'], criteria: ['one'], policy })
  for (const raw of [undefined, MARK, [], { blocks: [], integration: [], [MARK]: 1 }]) {
    rejects(() => resolveBlockPlan(freeze(raw), context), 'la raíz no es un objeto o tiene campos desconocidos')
  }
  rejects(() => resolveBlockPlan(freeze({ integration: [] }), context), 'blocks debe ser una lista')
  rejects(() => resolve(Array.from({ length: 9 }, (_, index) => block(`b${index}`))), 'admite como máximo 8 bloques')
  for (const integration of [MARK, [0], [2], [1.5], ['1']]) {
    rejects(() => resolve([block('a')], { integration }), 'integration debe listar criterios existentes')
  }

  const cases = [
    [{ [MARK]: 1 }, 'un bloque no es un objeto o tiene campos desconocidos'],
    ...[undefined, 'A', `${MARK}!`, 'a'.repeat(25)].map(id => [{ id }, 'hay un ID de bloque inválido']),
    ...[undefined, ' ', MARK.repeat(200)].map(goal => [{ goal }, 'cada objetivo debe tener texto y hasta 2000 caracteres']),
    ...[MARK, [2], [0]].map(criteria => [{ criteria }, 'un bloque debe listar criterios existentes']),
    [{ needs: MARK }, 'needs debe ser una lista'],
    ...[MARK, [MARK], ['constructor']].map(checks => [{ checks }, 'hay un control desconocido']),
    ...[['a'], [MARK]].map(needs => [{ needs }, 'una dependencia no corresponde a otro bloque'])
  ]
  for (const [changes, reason] of cases) {
    rejects(() => resolve([block('a', changes)], { files: ['src/a.js'] }), reason)
  }
  for (const files of [undefined, []]) {
    rejects(() => resolve([block('a', { files })], { files: [] }), 'cada bloque necesita al menos un archivo')
  }
  for (const file of [MARK, 'SRC/a.js']) {
    rejects(() => resolve([block('a', { files: [file] })], { files: ['src/a.js'] }), 'hay un archivo fuera de la tarea')
  }
  rejects(() => resolve([null], { files: [] }), 'un bloque no es un objeto o tiene campos desconocidos')
  rejects(() => resolve([block('a'), block('a', { files: ['b'] })]), 'hay IDs de bloque repetidos')
  rejects(() => resolve([block('a', { needs: ['b'] }), block('b', { needs: ['a'] })]),
    'las dependencias forman un ciclo')
})

test('rejects holes in every list', () => {
  // Not frozen through resolve(): the holes must reach the validation as they are.
  const context = freeze({ files: ['src/a.js'], criteria: ['one'], policy })
  const run = (changes, integration = []) => () =>
    resolveBlockPlan({ blocks: [block('a', changes)], integration }, context)
  for (const holes of [Array(1), [, 1], [1, ,]]) {
    rejects(run({}, holes), 'integration debe listar criterios existentes')
    rejects(run({ criteria: holes }), 'un bloque debe listar criterios existentes')
  }
  for (const files of [Array(1), [, 'src/a.js'], ['src/a.js', ,]]) {
    rejects(run({ files }), 'hay un archivo fuera de la tarea')
  }
  for (const checks of [Array(1), [, 'unit'], ['unit', ,]]) {
    rejects(run({ checks }), 'hay un control desconocido')
  }
  rejects(run({ needs: Array(1) }), 'una dependencia no corresponde a otro bloque')
  rejects(() => resolveBlockPlan({ blocks: Array(1), integration: [] }, context),
    'un bloque no es un objeto o tiene campos desconocidos')
})

test('rejects shared ownership, unowned files and uncovered criteria', () => {
  for (const [left, right] of [
    [`${MARK}.js`, `${MARK}.js`],
    ['src/File.js', 'src/file.js'],
    ['caf\u00e9.js', 'cafe\u0301.js'],
    ['stra\u00dfe.js', 'STRA\u1e9eE.js'],
    ['src/lib', 'src/lib/a.js'],
    ['Src/Lib/a.js', 'src/lib']
  ]) {
    rejects(() => resolve([block('a', { files: [left] }), block('b', { files: [right] })]),
      'dos bloques escriben en la misma ruta o en rutas que se pisan')
  }
  assert.equal(resolve([block('a', { files: ['src/lib'] }), block('b', { files: ['src/lib.js'] })]).mode, 'parallel')
  rejects(() => resolve([block('a')], { files: ['src/a.js', MARK] }), 'hay archivos de la tarea sin bloque responsable')
  rejects(() => resolve([block('a')], { criteria: ['one', MARK] }), 'hay criterios sin cubrir')
})

test('a fence on a list marker line is an error instead of a silent serial plan', () => {
  assert.throws(() => parseBlockPlan('- ```crew-blocks\n  {}\n  ```'), { message: 'El plan de bloques es inválido' })
})

test('a written null is not an absent plan', () => {
  assert.throws(() => parseBlockPlan('```crew-blocks\nnull\n```'), { message: 'El plan de bloques es inválido' })
})
