import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { constants } from 'node:os'
import { join, resolve } from 'node:path'

export async function factoryCheckout(checkout) {
  const root = resolve(checkout)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (manifest.name !== '@fyso-dev/crew-factory') throw Error('Select a Crew Factory source checkout.')
  return root
}

export async function factoryCli(cwd, args) {
  const [checkout, ...parameters] = args
  if (!checkout?.trim()) throw Error('Usage: crew factory <trusted-checkout> <command> [args...]')
  const root = await factoryCheckout(checkout)
  const child = spawn(process.execPath, [join(root, 'bin', 'crew.js'), ...parameters], {cwd, stdio: 'inherit'})
  const handlers = new Map(['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => child.kill(signal)]))
  for (const [signal, handler] of handlers) process.on(signal, handler)
  try {
    const [code, signal] = await once(child, 'exit')
    return code ?? 128 + constants.signals[signal]
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}
