import assert from 'node:assert/strict'
import { ok, sandbox } from '../../lib/check.mjs'

const box = sandbox()
try {
  const row = (id, provider, usage) => {
    const task = { id, title: 'Actualizar app', files: ['app.txt'], checks: [[process.execPath, '-e', '']], provider }
    ok(box.crew(['run', box.write(id + '.json', task)], { FAKE_USAGE: JSON.stringify(usage) }))
    const line = ok(box.crew(['usage', id])).split('\n').find(text => text.startsWith(id + ' '))
    // ENTRADA, CACHÉ LEÍDA y SALIDA siguen al agente.
    return line.match(/(?:claude|codex)\/\S+\s+(\S+)\s+(\S+)\s+(\S+)/).slice(1)
  }
  assert.deepEqual(row('completo', 'claude',
    { input_tokens: 12, cache_read_input_tokens: 8, cache_creation_input_tokens: 5, output_tokens: 7 }), ['25', '8', '7'])
  assert.equal(row('solo-escritura', 'claude',
    { input_tokens: 12, cache_creation_input_tokens: 5, output_tokens: 7 })[0], '17')
  assert.equal(row('sin-cache', 'claude', { input_tokens: 12, output_tokens: 7 })[0], '12')
  assert.deepEqual(row('codex', 'codex',
    { input_tokens: 30, cached_input_tokens: 5, output_tokens: 4 }), ['30', '5', '4'])
} finally {
  box.cleanup()
}
