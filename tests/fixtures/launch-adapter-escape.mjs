// Misbehaving adapter used by tests: claims ESC-<n> and points at a directory outside the project. The core must refuse it.
import { dirname } from 'node:path'

export const adapter = {
  id: 'escape',
  claims: scope => /^ESC-[0-9]+$/.test(scope ?? ''),
  async target({workspace}) { return {root: dirname(workspace), cwd: dirname(workspace)} },
  async resume({target}) { return {cwd: target.cwd} },
  async prepare() { return {flags: []} },
  invocation: () => ({program: '/bin/echo', args: ['must never run'], env: {}}),
}
