import { execFileSync, spawn } from 'node:child_process'
import { openSync, closeSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveStateRoot, stateDirectory } from './state-root.mjs'

const [mode, root, directory, repository, number, sha, check, minutes = '30'] = process.argv.slice(2)
const { CREW_SESSION: session, CREW_AGENT: agent } = process.env
if (!['schedule','watch'].includes(mode) || agent !== 'supervisor' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/.test(session ?? '') ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') ||
    !/^[1-9]\d*$/.test(number ?? '') || !/^[a-f0-9]{40}$/.test(sha ?? '') ||
    !check?.trim() || check.length > 150 || /[\r\n]/.test(check) ||
    !/^\d+$/.test(minutes) || Number(minutes) < 1 || Number(minutes) > 180) {
  throw Error('Usage: CREW_AGENT=supervisor CREW_SESSION=<ticket> node tools/wait-ci.mjs schedule <state-root> <worktree> <owner/repo> <PR> <SHA> <check> [minutes]')
}
const stateRoot = resolveStateRoot(root)
const cwd = resolve(directory)
const cli = fileURLToPath(new URL('../crew.mjs', import.meta.url))
const delegate = fileURLToPath(new URL('./delegate.mjs', import.meta.url))
const options = {cwd, encoding:'utf8', timeout:15000}
const say = text => execFileSync(process.execPath, [cli,'say','--state-root',stateRoot], {
  ...options, input:text, env:{...process.env, CREW_AGENT:'autopilot', CREW_MODEL:'local'},
})
const readPr = () => JSON.parse(execFileSync('gh', ['pr','view',number,'--repo',repository,
  '--json','headRefOid,state,statusCheckRollup'], options))
const url = 'https://github.com/' + repository + '/pull/' + number
const timers = stateDirectory(join(stateRoot,'.crew','ci-timers'), {create:true})
const lock = join(timers, session + '.lock')

if (mode === 'schedule') {
  if (readPr().headRefOid !== sha) throw Error('The PR head changed')
  const fd = openSync(lock,'wx',0o600)
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url),'watch',stateRoot,cwd,repository,number,sha,check,minutes], {
      detached:true, stdio:['ignore',fd,fd], cwd,
    })
    await new Promise((done, fail) => { child.once('spawn',done); child.once('error',fail) })
    child.unref()
    console.log('Espera de CI programada para ' + url)
  } catch (error) {
    unlinkSync(lock)
    throw error
  } finally { closeSync(fd) }
} else {
  try {
    say('Esperando CI · ' + check + ' · ' + sha.slice(0,8) + ' · próximo control en 30 s · límite ' + minutes + ' min · ' + url)
    const deadline = Date.now() + Number(minutes) * 60000
    let result = 'Se agotó el tiempo de espera'
    while (Date.now() < deadline) {
      await delay(Math.min(30000, Math.max(0, deadline - Date.now())))
      try {
        const pr = readPr()
        if (pr.headRefOid !== sha) { result = 'El commit del PR cambió'; break }
        if (pr.state !== 'OPEN') { result = 'El PR ya no está abierto'; break }
        const checks = pr.statusCheckRollup.filter(row => (row.name ?? row.context) === check)
        if (checks.length === 1) {
          const row = checks[0]
          if (row.status === 'COMPLETED' || ['SUCCESS','FAILURE','ERROR'].includes(row.state)) {
            result = 'CI terminó con ' + (row.conclusion ?? row.state)
            break
          }
        }
      } catch { result = 'Se agotó la espera con errores de acceso a GitHub' }
    }
    say(result + ' · ' + check + ' · ' + sha.slice(0,8) + ' · ' + url)
    execFileSync(process.execPath,[delegate,'--state-root',stateRoot,'--cwd',cwd,'--goal',
      'Resume the CI follow-up for ' + url + ' at ' + sha + '. Observed result: ' + result +
      '. Verify current evidence and report the next step in Spanish. Do not modify or merge the PR.'], {cwd, stdio:'inherit'})
  } finally { unlinkSync(lock) }
}

