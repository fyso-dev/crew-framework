import { execFileSync } from 'node:child_process'
import { checkOutput } from './check-output.js'
import { runBlocks } from './defrag.js'
import { assertUnchanged, buildTree } from './delivery.js'
import { events } from './events.js'
import { pauseReasons } from './monitor.js'
import { readRequests, requestedRun, requestUsage } from './request.js'
import { usageAttempts } from './usage.js'

// A person has to edit the worktree or start another request, so a resume would only fail again.
const stuck = run => ['check-repeated', 'check-exhausted', 'review-exhausted', 'flow-returns-exhausted', 'flow-rejected',
  'flow-attempts-exhausted', 'pr-out-of-scope', 'pr-changed'].includes(run.outcome?.reason)

const actionFor = run => run?.phase === 'awaiting-approval' ? 'approve'
  : run?.phase === 'paused' && run.outcome?.reason === 'no-change-needed' ? 'accept'
  :['active', 'starting'].includes(run?.phase) ? 'pause'
  : ['paused', 'interrupted'].includes(run?.phase) && !run.repair && !stuck(run) ? 'resume' : null

// What an interface needs to show a request and offer its next action.
export async function describeRequests(directory, id) {
  const rows = await readRequests(directory, id)
  if (id !== undefined && !rows.length) throw new Error('No hay un pedido con esa clave')
  const requests = rows.map(({ next, ...row }) => {
    const run = requestedRun(directory, row.task)
    const history = run ? events(directory, row.task) : []
    return {
      ...row,
      reason: run?.outcome?.message ?? pauseReasons[row.reason] ?? row.reason,
      action: actionFor(run) ?? (!run && row.status === 'paused' ? 'resume' : null),
      // An interface with its own buttons words this pause without naming terminal commands.
      ...(run?.outcome?.reason === 'check-environment' && {
        environment: { checkNumber: run.outcome.checkNumber, code: run.outcome.environment },
      }),
      // The worker's evidence, while it waits for a person and once accepted.
      ...((run?.outcome?.noChange || run?.outcome?.reason === 'no-change-needed') && {
        noChange: { evidence: run.outcome.evidence, accepted: Boolean(run.outcome.noChange) },
      }),
      // What the failed check printed, already bounded and redacted.
      ...((run?.outcome?.failures || run?.outcome?.outputTail) && {
        checkFailure: { checkNumber: run.outcome.checkNumber, ...checkOutput(run.outcome) },
      }),
      blocks: runBlocks(history),
      ...(id !== undefined && {
        base: run?.workspace?.base ?? null,
        changedFiles: run?.phase === 'review' ? run.outcome.files : null,
        usage: [...requestUsage(directory, row.task), ...(run ? usageAttempts(directory, row.task, history) : [])]
          .map(({ kind, attempt, provider, model, status, input, cached, output, usd }) => ({
            kind, attempt, provider, model, status, input: input ?? null, cached: cached ?? null, output: output ?? null, usd: usd ?? null,
          })),
      }),
    }
  })
  return { version: 1, requests }
}

// The exact tree the reviewer approved, never what the worktree holds now.
export function showPatch(directory, root, id) {
  const run = requestedRun(directory, id)
  if (run?.phase !== 'review' || !run.outcome?.candidate) throw new Error('El pedido no tiene un cambio revisado')
  const { workspace, outcome: { candidate, files } } = run
  if (!candidate.tree) return
  assertUnchanged(root, workspace, { candidate })
  const tree = buildTree(root, workspace, candidate, files)
  execFileSync('git', ['--no-replace-objects', 'diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color',
    '--src-prefix=a/', '--dst-prefix=b/', candidate.base, tree, '--'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'] })
}
