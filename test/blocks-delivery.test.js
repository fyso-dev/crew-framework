import { writeFileSync as write } from 'node:fs'
import { assert, delivery, dirname, fixture, join, test } from '../test-support/publication.js'

const plan = 'Plan\n```crew-blocks\n' + JSON.stringify({
  blocks: ['a', 'b'].map(id => ({ id, goal: 'Build ' + id, files: [id + '.txt'], criteria: [1], needs: [], checks: [] })),
  integration: [],
}) + '\n```'
const task = {
  id: 'flow', title: 'Implement both', files: ['a.txt', 'b.txt'], delivery,
  checks: [[process.execPath, '-e', "for (const name of ['a', 'b']) if (require('fs').readFileSync(name + '.txt', 'utf8') !== 'built') process.exit(1)"]],
  workflow: { mode: 'auto', criteria: ['Build both'], maxAttempts: 3, blocks: { maxLaunches: 2, checks: { unused: ['true'] } } },
}

function blocksFixture(t) {
  const f = fixture(t)
  write(join(dirname(f.pr), 'bin', 'codex'), '#!' + process.execPath + `
const fs = require('node:fs')
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', () => {
  const review = prompt.startsWith('Review this checked candidate')
  const readOnly = process.argv.includes('read-only')
  fs.appendFileSync(process.env.CREW_FIXTURE + '/trace', (review ? 'review' : readOnly ? 'plan' : 'worker') + '\\n')
  if (readOnly) {
    const text = review ? JSON.stringify({ verdict: 'approved', findings: [] }) : ${JSON.stringify(plan)}
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
  } else for (const file of JSON.parse(prompt.slice(prompt.lastIndexOf('\\n') + 1)).files) fs.writeFileSync(file, 'built')
  console.log(JSON.stringify({ type: 'turn.completed' }))
})
`, { mode: 0o700 })
  return { ...f, contract: f.json('task.json', task), agents: () => f.read('trace').trim().split('\n').sort() }
}

test('two blocks end in one reviewed PR even when its publication is interrupted', t => {
  const f = blocksFixture(t)
  f.mark('fail-post')
  f.crew('run', f.contract)
  assert.equal(f.exists('pr.json'), false)
  f.unmark('fail-post')
  const result = f.crew('publish', 'flow')
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const { head, number } = JSON.parse(f.read('pr.json'))
  assert.equal(number, 1)
  assert.equal(f.git('-C', f.remote, 'rev-parse', head.sha + '^{tree}'), f.state().outcome.candidate.tree)
  assert.equal(f.git('-C', f.remote, 'show', head.sha + ':a.txt') + f.git('-C', f.remote, 'show', head.sha + ':b.txt'), 'builtbuilt')
  assert.deepEqual(f.agents(), ['plan', 'review', 'worker', 'worker'])
  f.crew('publish', 'flow')
  assert.equal(f.read('pushes'), 'push\n')
})

test('a CI repair cannot exceed the launches authorized for the blocks', t => {
  const f = blocksFixture(t)
  const run = f.crew('run', f.contract)
  assert.equal(run.status, 0, run.stdout + run.stderr)
  f.json('inspection.json', { conclusion: 'FAILURE' })
  f.mark('follow-head')
  const repair = f.crew('repair', 'flow')
  assert.equal(repair.status, 1)
  assert.match(repair.stdout + repair.stderr, /maxLaunches/)
  assert.deepEqual(f.agents(), ['plan', 'review', 'worker', 'worker'])
  assert.equal(f.read('pushes'), 'push\n')
})
