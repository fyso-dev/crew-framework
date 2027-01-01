import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { cleanup, prepare, readFiles } from '../isolation.mjs'
import { files, model } from './policy.mjs'

export function fixture(item, source, scenario) {
  const box = prepare(item, source)
  let edits
  try {
    const apply = file => execFileSync('git', ['apply', join(item.path, file)], { cwd: box.repo, env: box.env })
    apply('reference.patch')
    if (scenario === 'false-positive') apply('negative.patch')
    edits = readFiles(box.repo, files)
    // Exercise complete, formatted files with escaped quotes and UTF-8 names.
    // The original pilot retained usage and a size failure, not generated text.
    const tests = JSON.parse(edits['regression.json'])
    const order = { tenant: 'Área "Sur"', key: 'cuenta/7', quantity: 2 }
    tests.push({ stock: 3, steps: [
      [order, { status: 201, remaining: 1 }],
      [{ ...order, key: 'otro', quantity: 1 }, { status: 201, remaining: 0 }],
      [order, { status: 201, remaining: 1 }],
      [{ ...order, quantity: 1 }, { status: 409 }],
      [{ ...order, key: 'nuevo' }, { status: 422 }],
    ] })
    // The second pilot recorded 6,923 serialized bytes. Recreate that size
    // with an independent missing-quantity case, without retaining model text.
    tests.push({ stock: 1, steps: [[{ tenant: 'norte', key: 'una' }, { status: 400 }]] })
    edits['regression.json'] = JSON.stringify(tests, null, scenario === 'oversized-review' ? 5 : 3) + '\n'
  } finally {
    cleanup(box)
  }
  return body => {
    const request = body.messages[0].content
    const content = request.startsWith('Respond') ? 'OK' : request.startsWith('Plan') ?
      'Implement the service, add regressions and document the API.' : request.startsWith('Implement') ?
      JSON.stringify(edits) : JSON.stringify({ verdict: 'approved', findings: [] })
    return { status: 200, body: {
      id: randomUUID(), model,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }],
    } }
  }
}
