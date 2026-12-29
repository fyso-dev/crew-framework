import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))

test('crew monitor opens Factory events and grouped usage from the current Git repository', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'factory-monitor-test-'))
  t.after(() => rmSync(cwd, {recursive:true, force:true}))
  execFileSync('git', ['init', '-q', cwd])
  const directory = join(cwd, '.git', 'crew-runs')
  mkdirSync(directory)
  const history = [
    {type:'planning',stage:'planning',attempt:1},
    {type:'usage',input:100,cached:50,output:25,usd:0},
    {type:'attempt',stage:'executing',attempt:1},
    {type:'verifying',stage:'verifying',attempt:1},
    {type:'attempt',stage:'executing',attempt:2},
  ]
  writeFileSync(join(directory, 'story.jsonl'), history.map(event => JSON.stringify({
    id:'story',time:'2026-12-28T22:00:00Z',...event,
  })).join('\n') + '\n')
  const blood = join(cwd, 'blood')
  writeFileSync(blood, '#!/bin/sh\ncat "$3"\n', {mode:0o700})
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], {
    cwd, env:{...process.env,CREW_BLOOD:blood}, encoding:'utf8',
  })
  assert.match(run('--help'), /monitor +Abrir la cola/)
  const output = run('monitor')
  assert.match(output, /metrics\t0\t0\tUSD 0.0000\tCola de Factory\t1/)
  assert.match(output, /queue\tstory\tEn ejecución\tImplementación/)
  assert.match(output, /stages\tPlanificación\t• Implementación ×2\tVerificación/)
  assert.match(output, /cost\tstory\t125 tokens registrados\tUSD 0.0000 \(parcial\)/)
  assert.match(output, /section\tactivity\tstory/)
})
