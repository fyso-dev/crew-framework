import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const readme = readFileSync('README.md', 'utf8')
const headings = [
  'Primer uso', 'Planificación y revisión', 'Ver el consumo', 'Supervisar una ejecución',
  'Revisar un resultado', 'Desarrollo', 'Cola local de tareas',
]
for (const heading of headings) assert.ok(readme.split('\n').includes('## ' + heading), 'falta ## ' + heading)

const section = readme.split(/^## Supervisar una ejecución$/m)[1].split(/^## /m)[0]
assert.match(section, /paused/)
assert.match(section, /out-of-scope/)

const lines = [...section.matchAll(/^```sh\n([\s\S]*?)^```/gm)]
  .flatMap(match => match[1].split('\n'))
  .map(line => line.trim())
  .filter(line => line.startsWith('crew '))

const arity = {
  run: [1], queue: [1, 2, 3], status: [0], usage: [0, 1, 2], watch: [0, 1],
  approve: [1], pause: [1], steer: [2], resume: [1], diff: [1],
}
const shown = new Set()
for (const line of lines) {
  const [, command, ...args] = line.match(/"[^"]*"|'[^']*'|#.*|\S+/g).filter(token => !token.startsWith('#'))
  assert.ok(arity[command]?.includes(args.length), 'uso inválido: ' + line)
  if (command === 'steer') assert.match(args[1], /^["'].+["']$/, 'instrucción sin comillas: ' + line)
  if (args.length) shown.add(command)
}
for (const command of ['diff', 'pause', 'steer', 'resume']) {
  assert.ok(shown.has(command), 'falta un ejemplo de crew ' + command)
}
