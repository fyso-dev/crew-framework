import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const sha = text => createHash('sha256').update(text).digest('hex')

// An operator selects a reviewed reference independently of the simulated worker.
export function reference(state, work = state) {
  const configPath = join(state, '.crew/config.json')
  const config = JSON.parse(readFileSync(configPath))
  const goal = readFileSync(join(state, '.crew/goal.md'), 'utf8').trim()
  const file = join(work, 'approved.txt')
  writeFileSync(file, 'expected result\n')
  config.evolution ??= {}
  config.evolution.acceptance = { goalSha256: sha(goal), files: { 'approved.txt': sha('expected result\n') } }
  writeFileSync(configPath, JSON.stringify(config))
  return file
}
