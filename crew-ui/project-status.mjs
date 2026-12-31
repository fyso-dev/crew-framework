import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const maxMarkdownBytes = 64 * 1024

export const publishProjectStatusDefinition = {
  name:'crew_publish_project_status',
  description:'Replace the current project status Markdown and return its stable Crew URL. Use after an authorized project status update, then share the returned URL.',
  inputSchema:{type:'object',additionalProperties:false,required:['markdown'],properties:{
    markdown:{type:'string',minLength:1,maxLength:maxMarkdownBytes},
  }},
}

export function projectStatusUrl(origin, projectPath = '/') {
  return new URL(projectPath + '#view=project-status',origin).href
}

async function statusDirectory({workspace,state}, {create = false} = {}) {
  const project = await realpath(workspace)
  if (await realpath(dirname(state)) !== project) throw Error('Invalid Crew project state directory')
  const root = join(project,basename(state))
  const privateDirectory = async path => {
    const info = await lstat(path)
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022))
      throw Error('Unsafe Crew project state directory')
  }
  await privateDirectory(root)
  const directory = join(root,'operator-chat')
  if (create) await mkdir(directory,{mode:0o700}).catch(error => { if (error.code !== 'EEXIST') throw error })
  await privateDirectory(directory)
  return directory
}

export async function readProjectStatus(project) {
  let file
  try {
    const directory = await statusDirectory(project)
    file = await open(join(directory,'project-status.md'),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o022) || info.size > maxMarkdownBytes)
      throw Error('Invalid Crew project status file')
    const chunks = []
    for await (const chunk of file.createReadStream({end:maxMarkdownBytes,autoClose:false})) chunks.push(chunk)
    const content = Buffer.concat(chunks)
    if (content.length > maxMarkdownBytes) throw Error('Crew project status is too large')
    return {markdown:content.toString('utf8'),updatedAt:info.mtime.toISOString()}
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return {markdown:null,updatedAt:null}
  } finally { await file?.close() }
}

export async function publishProjectStatus(project,args,url) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).length !== 1 || !Object.hasOwn(args,'markdown') ||
      typeof args.markdown !== 'string' || !args.markdown.trim() ||
      Buffer.byteLength(args.markdown) > maxMarkdownBytes)
    throw Error('Expected non-empty project status Markdown up to 64 KiB')
  const directory = await statusDirectory(project,{create:true})
  const path = join(directory,'project-status.md')
  const temporary = path + '.' + randomUUID()
  await writeFile(temporary,args.markdown,{flag:'wx',mode:0o600}).catch(async error => {
    if (error.code !== 'EEXIST') await rm(temporary,{force:true}).catch(() => { /* Temporary file cleanup is best effort. */ })
    throw error
  })
  try { await rename(temporary,path) }
  finally { await rm(temporary,{force:true}).catch(() => { /* Temporary file cleanup is best effort. */ }) }
  return {url}
}
