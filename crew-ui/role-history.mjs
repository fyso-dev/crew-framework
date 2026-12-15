import { createReadStream } from 'node:fs'
import { readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createZstdDecompress } from 'node:zlib'
import { createHash } from 'node:crypto'

async function metadata(path, claude) {
  const file = createReadStream(path, {highWaterMark:8192})
  const stream = path.endsWith('.zst') ? file.pipe(createZstdDecompress()) : file
  if (stream !== file) file.on('error', error => stream.destroy(error))
  let buffer = ''
  try {
    for await (const part of stream.setEncoding('utf8')) {
      buffer += part
      if (buffer.length > 2_000_000) break
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (claude && !line.includes('"cwd"')) continue
        const row = JSON.parse(line)
        if (!claude) return row.type === 'session_meta' ? row.payload : null
        if (row.cwd) return row
      }
    }
  } finally { stream.destroy(); file.destroy() }
}

export async function roleHistory(workspace, state) {
  const cache = join(state,'role-history.json')
  const records = JSON.parse(await readFile(cache,'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return '{}'
  }))
  const roots = [workspace, resolve(workspace,'../schema-forge')]
  const agents = new Set((await readdir(join(workspace,'.crew/agents'))).map(name => name.replace(/\.md$/, '')))
  const queue = []
  for (const folder of ['.codex/sessions','.codex/archived_sessions','.claude/projects']) {
    const base = join(homedir(),folder)
    const claude = folder.startsWith('.claude')
    const files = await readdir(base,{recursive:true}).catch(error => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    for (const name of files) {
      if (!/\.jsonl(\.zst)?$/.test(name)) continue
      if (claude && !roots.some(root => name.startsWith(root.replace(/[^a-zA-Z0-9]/g,'-')))) continue
      const key = createHash('sha256').update(name.split('/').pop().replace(/\.zst$/, '')).digest('hex')
      if (!Object.hasOwn(records,key)) queue.push({key,path:join(base,name),claude})
    }
  }
  let failures = 0
  async function worker() {
    while (queue.length) {
      const {key,path,claude} = queue.pop()
      try {
        const info = await metadata(path,claude)
        if (!info) { records[key] = null; continue }
        const project = roots.findIndex(root => info.cwd === root || info.cwd?.startsWith(root + '/'))
        if (project < 0) { records[key] = null; continue }
        let role = info.agent_role
        if (claude && path.includes('/subagents/')) {
          const meta = await readFile(path.replace(/\.jsonl$/,'.meta.json'),'utf8').catch(() => null)
          if (meta) role = JSON.parse(meta).agentType
        }
        records[key] = agents.has(role) ? {role,project,time:info.timestamp,provider:claude?'Claude':'Codex'} : null
      } catch { failures++ }
    }
  }
  await Promise.all(Array.from({length:5},worker))
  const tmp = cache + '.' + process.pid
  await writeFile(tmp,JSON.stringify(records),{mode:0o600,flag:'wx'})
  await rename(tmp,cache)
  return {roles:Object.values(records).filter(Boolean),failures}
}
