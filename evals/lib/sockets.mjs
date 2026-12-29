import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { removeSocket } from '../../src/process-group.js'

// Si se interrumpió a Crew, sus sockets quedan en /tmp. Borra los que registró un repositorio.
export function removeSockets(repo) {
  for (const kind of ['crew-runs', 'crew-queue']) {
    const runs = join(repo, '.git', kind)
    if (!existsSync(runs)) continue
    for (const entry of readdirSync(runs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const name of readdirSync(join(runs, entry.name))) {
        if (name !== 'state.json' && !/^owner-.*\.json$/.test(name)) continue
        let value
        try {
          value = JSON.parse(readFileSync(join(runs, entry.name, name), 'utf8'))
        } catch {
          continue
        }
        const socket = name === 'state.json' ? value?.group : value?.socket
        if (socket) removeSocket(socket)
      }
    }
  }
}
