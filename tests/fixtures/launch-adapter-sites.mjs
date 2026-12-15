// Second launch adapter, used to prove the extension contract is not Etendo shaped (docs/launch-adapters.md).
// Scope "SITE-<n>" runs from <project>/sites/<n> through the core `crew run`. Install it with
// CREW_LAUNCH_ADAPTERS=/absolute/path/to/launch-adapter-sites.mjs
import { join } from 'node:path'

import { contained, coreRunInvocation } from '../../crew-ui/launch-adapters.mjs'

const scopePattern = /^SITE-([0-9]+)$/

export const adapter = {
  id: 'sites',
  claims: scope => scopePattern.test(scope ?? ''),
  validateScope(scope) { if (!scopePattern.test(scope ?? '')) throw Error('A site session is named SITE-<n>') },
  async target({workspace, scope}) {
    const dir = join(workspace, 'sites', scopePattern.exec(scope)[1])
    const root = await contained(workspace, dir, 'Site directory')
    return {root, cwd: root}
  },
  async resume({target}) { return {cwd: target.cwd} },
  async prepare() { return {flags: []} },
  invocation: ({workspace, scope, label, claude, target}) => coreRunInvocation({workspace, scope, label, claude, cwd: target.cwd}),
}
