import { spawn } from 'node:child_process'
import { providerUsage } from './evolution.mjs'

export function cleanTerminalText(value) {
  return value
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)|[@-Z\\-_])/gu, '')
    .replace(/\r\n?/gu, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, '')
}

export function codexTurn(prompt, onMessage, { evolving = false, review = false, timeoutMs, env = process.env, cwd } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      const args = ['exec', '--ephemeral', '--sandbox', evolving && !review ? 'workspace-write' : 'read-only']
      if (evolving || cwd) args.push('--ignore-user-config')
      if (cwd) args.push('--skip-git-repo-check')
      child = spawn('codex', [...args, '--json', '-m', env.CREW_MODEL, '-'], {
        cwd,
        stdio: ['pipe', 'pipe', 'ignore', ...(evolving ? [3] : [])],
        detached: Boolean(timeoutMs),
        env: review ? { ...env, CREW_AGENT: 'reviewer' } : env,
      })
    } catch {
      reject(new Error('codex'))
      return
    }

    let timedOut = false
    const timer = timeoutMs && setTimeout(() => {
      timedOut = true
      // Queue workers own a process group so a timed-out helper cannot keep
      // writing after the next attempt starts. Wait for close before returning.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }, timeoutMs)
    let remainder = ''
    let turnCompleted = false
    let usage = null
    let turnFailed = false
    let sawResponse = false
    let invalidOutput = false
    let spawnError = false

    const consumeLine = line => {
      if (!line) return
      let event
      try { event = JSON.parse(line) } catch {
        invalidOutput = true
        return
      }
      if (event?.type === 'turn.failed' || event?.type === 'error') turnFailed = true
      if (event?.type === 'turn.completed') {
        turnCompleted = true
        usage = providerUsage(event.usage)
      }
      if (event?.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        const text = cleanTerminalText(event.item.text)
        if (text.trim()) {
          sawResponse = true
          onMessage(text)
        }
      }
    }

    child.on('error', () => { spawnError = true })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      remainder += chunk
      let newline
      while ((newline = remainder.indexOf('\n')) !== -1) {
        consumeLine(remainder.slice(0, newline))
        remainder = remainder.slice(newline + 1)
      }
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (remainder) consumeLine(remainder)
      if (timedOut || code !== 0 || spawnError || invalidOutput || turnFailed || !turnCompleted || !sawResponse) {
        reject(Object.assign(new Error('codex result'), { usage, timedOut }))
      } else {
        resolve(usage)
      }
    })
    child.stdin.on('error', () => { spawnError = true })
    child.stdin.end(prompt)
  })
}
