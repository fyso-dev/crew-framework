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
