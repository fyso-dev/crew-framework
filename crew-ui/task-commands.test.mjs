import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseTaskCommands } from './flow-policy.mjs'

test('task commands need the marker after a fixed program and take no shell syntax', () => {
  const good = ['tracker show {task}', 'tracker show --key={task} --plain', 'bash scripts/show.sh {task}']
  assert.deepEqual(parseTaskCommands(good), good)
  assert.deepEqual(parseTaskCommands(), [])
  for (const bad of ['tracker show app-1', '{task}', '{task} show', 'tracker show {task}; ls', 'tracker show {task} | cat',
    'tracker show "{task}"', 'tracker show {other} {task}', 'node {task}', 'bash {task}', 'npx {task}', 'python3 -m {task}', 'sudo tracker {task}'])
    assert.throws(() => parseTaskCommands([bad]), /taskCommands/, bad)
  for (const bad of ['tracker show {task}', [1], ['a {task}', 'a {task}']]) assert.throws(() => parseTaskCommands(bad), /taskCommands/)
})
