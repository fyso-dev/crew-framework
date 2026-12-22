import { spawn as spawnProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { isAbsolute, posix } from 'node:path'
import { fileURLToPath } from 'node:url'

// Hands one reviewed action ID to the owner's own interactive terminal. The terminal runs
// `crew actions run|reject <id>`, which shows the full action and asks for confirmation.
// Nothing here runs, approves or reads an action: only a validated UUID and a decision word
// travel, never a payload, and untrusted text never becomes shell syntax.

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const decisions = new Set(['run', 'reject'])
export const crewScript = fileURLToPath(new URL('../crew.mjs', import.meta.url))

// Static AppleScript. Every value arrives as a positional argument and `quoted form of`
// makes each one a single safe shell word; no value is ever spliced into this text.
export const terminalScript = `on run argv
	set quotedParts to {}
	repeat with piece in argv
		set end of quotedParts to quoted form of (piece as text)
	end repeat
	set AppleScript's text item delimiters to " "
	set shellText to quotedParts as text
	tell application "Terminal"
		activate
		do script shellText
	end tell
end run`

const safeWord = /^[A-Za-z0-9_@%+=:,./~-]+$/
const environmentNames = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'DISPLAY',
  'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']
const linuxTerminals = ['/usr/bin/x-terminal-emulator']

export class TerminalUnavailable extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TerminalUnavailable'
    this.code = code
  }
}

/** The command the owner can type by hand when no terminal can be opened. */
export const manualCommand = (id, decision) => {
  if (!idPattern.test(id) || !decisions.has(decision)) throw new TypeError('Invalid human action handoff')
  return `crew actions ${decision} ${id}`
}

/**
 * The command line of one handoff: `node crew.mjs actions --state-root <project> <rest...>`. The option follows the
 * `actions` command, as crew.mjs reads it. The terminal's CLI re-reads and shows the action; no payload is passed.
 */
export const cliArguments = (workspace, rest, {nodePath = process.execPath, crewPath = crewScript} = {}) =>
  [nodePath, crewPath, 'actions', '--state-root', workspace, ...rest]

/** Only fixed names pass: the agent and session variables of the server's own shell must not reach the owner's terminal. */
function cleanEnvironment(env) {
  return Object.fromEntries(environmentNames.filter(name => typeof env[name] === 'string' && env[name]).map(name => [name, env[name]]))
}

const plain = value => typeof value === 'string' && value.length > 0 && value.length < 4096 && !/[\u0000-\u001f\u007f]/.test(value)

/** Copyable arguments for a POSIX shell on the project host, independent of any terminal app. */
export async function copyCliPrefix(workspace, {platform = process.platform, nodePath = process.execPath, crewPath = crewScript} = {}) {
  const unsafe = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u
  const paths = [nodePath, crewPath, workspace]
  if (platform === 'win32' || !paths.every(path => plain(path) && posix.isAbsolute(path) &&
      !unsafe.test(path.replaceAll(' ', '')))) return undefined
  try {
    const [node, crew, project] = await Promise.all(paths.map(path => stat(path)))
    if (!node.isFile() || !crew.isFile() || !project.isDirectory()) return undefined
    await Promise.all([access(nodePath, constants.X_OK), access(crewPath, constants.R_OK)])
    return cliArguments(workspace, [], {nodePath, crewPath})
  } catch { return undefined }
}

/**
 * The process to start, as a program and an argument array. Throws TerminalUnavailable when this
 * machine cannot safely show the owner a terminal; the caller then offers the manual command.
 */
export async function terminalPlan({workspace, id, decision}, {platform = process.platform, env = process.env,
  nodePath = process.execPath, crewPath = crewScript, check = access} = {}) {
  if (!idPattern.test(id) || !decisions.has(decision)) throw new TypeError('Invalid human action handoff')
  if (env.CREW_HUMAN_ACTION_TERMINAL === '0') throw new TerminalUnavailable('disabled', 'Terminal handoff is disabled by policy')
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.CI) throw new TerminalUnavailable('remote', 'No local terminal in a remote or automated session')
  const paths = [nodePath, crewPath, workspace]
  if (!paths.every(path => plain(path) && isAbsolute(path))) throw new TerminalUnavailable('unsafe', 'Unsupported local path')
  const words = cliArguments(workspace, [decision, id], {nodePath, crewPath})
  const environment = cleanEnvironment(env)
  if (platform === 'darwin') {
    await check('/usr/bin/osascript', constants.X_OK).catch(() => { throw new TerminalUnavailable('unsupported', 'osascript is unavailable') })
    return {file: '/usr/bin/osascript', args: ['-e', terminalScript, ...words], env: environment, waitMs: 15000}
  }
  if (platform === 'linux') {
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) throw new TerminalUnavailable('unsupported', 'No graphical session')
    // Terminals differ in how -e splits its command, so only paths that parse the same either way are used.
    if (!words.every(word => safeWord.test(word))) throw new TerminalUnavailable('unsafe', 'Path needs shell quoting')
    for (const file of linuxTerminals) {
      if (await check(file, constants.X_OK).then(() => true, () => false)) return {file, args: ['-e', ...words], env: environment, waitMs: 800}
    }
  }
  throw new TerminalUnavailable('unsupported', 'No supported local terminal')
}

function start({file, args, env, waitMs}, spawn) {
  return new Promise((resolve, reject) => {
    let done = false
    let timer
    const finish = (error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      error ? reject(error) : resolve()
    }
    const failure = () => new TerminalUnavailable('failed', 'The terminal did not start')
    let child
    try { child = spawn(file, args, {env, stdio: 'ignore', detached: true, windowsHide: true, shell: false}) }
    catch { return finish(failure()) }
    timer = setTimeout(() => finish(), waitMs)
    child.once('error', () => finish(failure()))
    child.once('exit', code => finish(code === 0 ? undefined : failure()))
    child.unref?.()
  })
}

/** Opens the owner's terminal for one action. Resolves when it started; rejects with TerminalUnavailable. */
export async function openHumanActionTerminal(handoff, options = {}) {
  const {spawn = spawnProcess, ...planOptions} = options
  if (!await stat(handoff.workspace).then(info => info.isDirectory(), () => false)) throw new TerminalUnavailable('unsafe', 'Unknown project')
  await start(await terminalPlan(handoff, planOptions), spawn)
  return {opened: true}
}
