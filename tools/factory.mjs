import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { constants } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

async function factoryCheckout(checkout) {
  if (!isAbsolute(checkout)) throw Error('CREW_FACTORY_CHECKOUT must be an absolute path.')
  const root = resolve(checkout)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  if (manifest.name !== '@fyso-dev/crew-factory') throw Error('Select a Crew Factory source checkout.')
  return root
}

export async function factoryCli(cwd, checkout, args) {
  if (!checkout?.trim()) throw Error('Set CREW_FACTORY_CHECKOUT to the absolute path of a trusted Crew Factory checkout.')
  const root = await factoryCheckout(checkout)
  const child = spawn(process.execPath, [join(root, 'bin', 'crew.js'), ...args], {cwd, stdio: 'inherit'})
  const handlers = new Map(['SIGINT', 'SIGTERM', 'SIGHUP'].map(signal => [signal, () => child.kill(signal)]))
  for (const [signal, handler] of handlers) process.on(signal, handler)
  try {
    const [code, signal] = await once(child, 'exit')
    return code ?? 128 + constants.signals[signal]
  } finally {
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}
