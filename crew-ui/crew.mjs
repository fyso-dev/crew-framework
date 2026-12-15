// Project Crew state: which tool calls refer to .crew files, and the local instruction files.
import { lstat, open, readdir } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { bounded, redact } from './redact.mjs'
import { toolIndex } from '../tools/tool-registry.mjs'

export function inWorkspace(workspace, cwd) {
  if (!isAbsolute(cwd)) return false
  const path = relative(workspace, cwd)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

// wholeKey values are one path (spaces included); commandKey values are split into words.
const wholeKey = /^(file_path|path|notebook_path|cwd|workdir|glob|paths|files)$/
const commandKey = /^(command|cmd)$/
const separators = /[\s'"`=;|&<>(){}[\],]+/
const heredoc = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g
const patchFile = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm

/** Strings of a structured tool input that name files. File contents are not looked at. */
function pathStrings(name, input) {
  let value = input
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch {
      // Codex sends patches and scripts as free text.
      const patched = [...input.matchAll(patchFile)].map(match => match[1])
      const isPatch = patched.length || input.startsWith('*** Begin Patch')
      return {base:null, strings:isPatch ? patched.map(text => [true, text]) : [[false, input]]}
    }
  }
  if (!value || typeof value !== 'object') return {base:null, strings:[]}
  const strings = []
  const visit = (node, key, depth) => {
    if (depth > 4 || strings.length > 40) return
    if (typeof node === 'string') {
      const whole = wholeKey.test(key) || (key === 'pattern' && name === 'Glob')
      if (whole || commandKey.test(key)) strings.push([whole, node.slice(0, 20000)])
    } else if (Array.isArray(node)) node.forEach(item => visit(item, key, depth + 1))
    else if (node && typeof node === 'object') Object.entries(node).forEach(([k, item]) => visit(item, k, depth + 1))
  }
  visit(value, '', 0)
  // A relative Glob pattern is relative to the searched path.
  const searched = name === 'Glob' && String(value.path ?? '').startsWith('/') ? value.path : undefined
  const base = value.workdir ?? value.cwd ?? searched
  return {base:typeof base === 'string' ? base : null, strings}
}

/** Workspace-relative .crew paths named by a tool call; anything outside the workspace is ignored. */
export function crewPaths(name, input, {workspace, cwd} = {}) {
  if (!workspace || input === undefined || input === null) return []
  const {base, strings} = pathStrings(name, input)
  const from = base ? resolve(cwd ?? workspace, base) : cwd
  const found = new Set()
  for (const [whole, string] of strings) {
    const text = whole ? string : string.slice(0, 20000).replace(heredoc, '')
    const moved = /^\s*cd\s+(['"]?)([^\s'";&|]+)\1\s*(?:&&|;)/.exec(text)
    const here = moved && from ? resolve(from, moved[2]) : from
    for (const token of whole ? [text] : text.split(separators)) {
      if (!token.split('/').includes('.crew')) continue
      const expanded = token.startsWith('~/') ? join(homedir(), token.slice(2)) : token
      if (!expanded.startsWith('/') && !here) continue
      const local = relative(workspace, resolve(here ?? '/', expanded))
      const parts = local.split(sep)
      if (parts[0] === '..' || !parts.includes('.crew')) continue
      if (found.size < 20) found.add(redact(local).slice(0, 300))
    }
  }
  return [...found]
}

async function readLocal(path) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    if (!stat.isFile()) return null
    const buffer = Buffer.alloc(Math.min(stat.size, 128 * 1024))
    const {bytesRead} = await file.read(buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, bytesRead).toString('utf8')
    if (!text.trim()) return null
    return {text:bounded(text, 24000), modified:new Date(stat.mtimeMs).toISOString()}
  } catch { return null }
  finally { await file?.close() }
}

const directory = async path => (await lstat(path).catch(() => null))?.isDirectory() ?? false

/** The Crew files as they are on disk now, only for the roles the shown sessions name. */
export async function crewFiles(workspace, roles) {
  const result = {purpose:null, roles:{}}
  const state = join(workspace, '.crew')
  if (!await directory(state)) return result
  result.purpose = await readLocal(join(state, 'purpose.md'))
  if (!await directory(join(state, 'agents'))) return result
  for (const role of new Set(roles)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(role ?? '')) continue
    const file = await readLocal(join(state, 'agents', role + '.md'))
    if (file) result.roles[role] = file
  }
  return result
}


export async function crewCatalog(workspace) {
  const root = join(workspace, '.crew')
  const items = []
  if (!await directory(root)) return items
  for (const group of ['agents','skills','tools','knowledge']) {
    const folder = join(root,group)
    if (!await directory(folder)) continue
    const entries = await readdir(folder,{withFileTypes:true}).catch(() => [])
    for (const entry of entries) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(entry.name)) continue
      let path = entry.name
      if (entry.isDirectory() && group === 'skills') path += '/SKILL.md'
      else if (entry.isDirectory() && group === 'tools') path += '/README.md'
      else if (!entry.isFile() || !path.endsWith('.md') && group !== 'tools') continue
      const doc = path.endsWith('.md') ? await readLocal(join(folder,path)) : null
      if (!doc && group !== 'tools') continue
      items.push({group,name:entry.name.replace(/\.md$/, ''),path:group + '/' + (doc ? path : entry.name), ...doc})
    }
  }
  // Never send private recipe steps, literal parameters, examples or run logs to the browser.
  try {
    for (const tool of toolIndex(workspace)) {
      if (!tool.active) continue
      const {name,revision,operations,holdouts} = tool
      items.push({group:'tools',name,revision,path:'recipes/' + name,
        text:'Receta aprobada · v' + revision + ' · ' + holdouts + ' pruebas independientes\n\n' + operations.join(' → ')})
    }
  } catch { /* Keep unrelated project docs available when private history is unavailable. */ }
  return items.sort((a,b) => a.name.localeCompare(b.name))
}
