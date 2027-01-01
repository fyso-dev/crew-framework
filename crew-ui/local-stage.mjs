// The process of a flow stage with engine "local". launch.mjs starts it through `crew run` in place of a Claude session,
// so the queue, Dagu, the receipts and the history stay the same. It runs the command the run pinned from the
// project's workflow.json and turns its exit status into the stage result. This process never calls a model.
import {spawn} from 'node:child_process'
import {readFile, realpath} from 'node:fs/promises'
import {join} from 'node:path'

import {identityPattern, uuidPattern} from './operator.mjs'

// Enough for a whole evidence line (8000 characters) after other output.
const kept = 16384
const rejectedExit = 3
// Only a stage with `fallback` reads it this way: its agent then takes the case.
const undecidedExit = 4
const state = join(process.env.CREW_STATE_ROOT ?? '','.crew'), task = process.env.CREW_SESSION ?? ''
const sessionId = process.argv[process.argv.indexOf('--session-id') + 1]

class Blocked extends Error {}
const blocked = message => { throw new Blocked(message) }
// Only this wrapper writes the stage's record lines: nothing the command printed may read as one.
const quoted = line => /^\s*CREW_/.test(line) ? '· ' + line.trim() : line
const say = lines => { if (lines.length) console.log(lines.map(quoted).join('\n')) }
const finish = result => console.log('CREW_RESULT: ' + result)

async function pinnedCommand() {
  if (!process.env.CREW_STATE_ROOT || !identityPattern.test(task) || !uuidPattern.test(sessionId ?? ''))
    blocked('A local stage only starts from a flow.')
  const run = JSON.parse(await readFile(join(state,'flows',task + '.json'),'utf8'))
  const step = run.steps?.[run.step-1]
  if (run.task !== task || run.sessionId !== sessionId || !uuidPattern.test(run.jobId) || step?.engine !== 'local')
    blocked('The flow changed before the local stage started.')
  const command = run.localStages?.[step.status]
  if (!command) blocked('This run pinned no command for the stage ' + step.status + '.')
  return {command, fallback:step.fallback === true}
}

const tail = stream => {
  let text = ''
  stream.setEncoding('utf8').on('data',chunk => { text = (text + chunk).slice(-kept) })
  return () => {
    const lines = text.split(/\r?\n/)
    while (lines.length && !lines.at(-1).trim()) lines.pop()
    return lines
  }
}

// It stays in this process group, so stopping the stage also stops the command.
function execute([program,...args], cwd) {
  const child = spawn(program,args,{cwd,env:{...process.env,CREW_MODEL:'local'},stdio:['ignore','pipe','pipe']})
  const out = tail(child.stdout), errors = tail(child.stderr)
  return new Promise(resolve => {
    child.on('error',error => resolve({failure:error.code ?? error.message,out:[],errors:[]}))
    child.on('close',(code,signal) => resolve({code,signal,out:out(),errors:errors()}))
  })
}

try {
  const {command,fallback} = await pinnedCommand()
  const {code,signal,failure,out,errors} = await execute(command,await realpath(process.cwd()))
  const result = code === 0 ? 'OK' : code === rejectedExit ? 'REJECTED'
    : fallback && code === undecidedExit ? 'UNDECIDED' : 'BLOCKED'
  // The evidence line stays as written only when it is the last thing the command said; the flow checks it.
  const evidence = ['OK','REJECTED'].includes(result) && out.at(-1)?.startsWith('CREW_EVIDENCE: ') ? out.pop() : null
  // First, because a blocked report is read from its start.
  if (result === 'BLOCKED') console.log('The local stage command ' + (failure ? 'did not start (' + failure + ').'
    : signal ? 'was ended by ' + signal + '.' : 'exited with ' + code + '.'))
  say(errors)
  say(out)
  if (result !== 'BLOCKED' && !errors.length && !out.length) console.log('The local stage command exited with ' + code + '.')
  if (evidence) console.log(evidence)
  finish(result)
} catch (error) {
  console.log(error instanceof Blocked ? error.message : 'The local stage failed: ' + String(error.message).split('\n')[0])
  finish('BLOCKED')
}
