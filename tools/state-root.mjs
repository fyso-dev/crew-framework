import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve, join } from 'node:path'

function safeDirectory(path) {
  let stat
  try { stat = lstatSync(path) } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Project state directory does not exist: ${path}`)
    throw error
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Unsafe project state directory: ${path}`)
}

export function resolveStateRoot(value, invocationCwd = process.cwd()) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('State root must be a non-empty path')
  const root = resolve(invocationCwd, value)
  if (!isAbsolute(root)) throw new Error('State root must resolve to an absolute path')

  safeDirectory(root)
  const crew = join(root, '.crew')
  safeDirectory(crew)
  const configPath = join(crew, 'config.json')
  let stat
  try { stat = lstatSync(configPath) } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Project state config is missing: ${configPath}`)
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Unsafe project state config: ${configPath}`)

  let config
  try { config = JSON.parse(readFileSync(configPath, 'utf8')) } catch {
    throw new Error(`Invalid project state config: ${configPath}`)
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) || typeof config.name !== 'string' || !config.name.trim() || typeof config.framework !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(config.framework)) {
    throw new Error(`Invalid project state config: ${configPath}`)
  }
  return root
}
