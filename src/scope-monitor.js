import { changedFiles } from './git.js'

export function startScopeMonitor(workspace, allowed, { onChange, onViolation, onError, intervalMs = 250 }) {
  let previous = '[]'
  const timer = setInterval(() => {
    let files
    try {
      files = changedFiles(workspace).sort()
    } catch (error) {
      stop()
      onError(error)
      return
    }
    const snapshot = JSON.stringify(files)
    if (snapshot === previous) return
    previous = snapshot
    onChange(files)
    const outside = files.filter(file => !allowed.has(file))
    if (outside.length) {
      stop()
      onViolation(outside)
    }
  }, intervalMs)
  const stop = () => clearInterval(timer)
  return stop
}
