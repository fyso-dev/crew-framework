// Errors met while a flow is checked or advanced: which are worth another try, and how they are reported.
import { homedir } from 'node:os'
import { redact } from './redact.mjs'

const transientCodes = new Set(['EMFILE','ENFILE','EAGAIN','EBUSY','EINTR','EIO','ENOMEM','ETIMEDOUT','ECONNRESET',
  'ECONNREFUSED','EPIPE','busy','unavailable'])

/** True when trying again may succeed: the machine or a service was short of something, not the flow wrong. */
export function transientError(error, depth = 0) {
  if (!error || depth > 3) return false
  // A child process stopped by its timeout has no code; one stopped for too much output has an ERR_ code.
  if (transientCodes.has(error.code) || (error.killed === true && error.code == null)) return true
  return transientError(error.cause, depth + 1)
}

/** One line for the flow timeline: redacted, with local paths shortened and no stack. */
export function errorCause(error, workspace) {
  let text = redact(String(error?.message || error))
  if (typeof error?.code === 'string' && !text.includes(error.code)) text = error.code + ': ' + text
  for (const [path, short] of [[workspace,'.'],[homedir(),'~']])
    if (path && path.length > 1) text = text.replaceAll(path,short)
  return text.replace(/\s+/g,' ').trim().slice(0,500)
}

export function logError(context, error) {
  const detail = [error?.stack ?? String(error), ...(error?.cause ? ['Caused by: ' + (error.cause.stack ?? error.cause)] : [])]
  console.error(redact('Crew: ' + context + ': ' + detail.join('\n')))
}
