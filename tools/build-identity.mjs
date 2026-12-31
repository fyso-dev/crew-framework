// Which Crew code is this: the version plus the commit it was built from. The commit is never guessed.
import {execFile} from 'node:child_process'
import {constants} from 'node:fs'
import {lstat, open} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'

const source = fileURLToPath(new URL('../',import.meta.url))
export const sha = value => typeof value === 'string' && /^[a-f0-9]{7,40}$/i.test(value) ? value.toLowerCase() : null

export async function bytes(path) {
  let file
  try {
    file = await open(path,constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    const info = await file.stat()
    if (info.isFile() && info.size <= 1048576) return await file.readFile()
  } catch { /* Missing or unreadable files cannot prove alignment. */ }
  finally { await file?.close() }
}

export async function json(path) {
  try { return JSON.parse(await bytes(path)) ?? {} } catch { return {} }
}

async function git(root,...args) {
  const env = {...process.env}
  // A hook or a wrapping tool may point these at another repository.
  for (const name of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_NAMESPACE']) delete env[name]
  const {stdout} = await promisify(execFile)('git',['--no-optional-locks',...args],{cwd:root,env,timeout:1500})
  return stdout.trim()
}

// Sources in order: snapshot file, the gitHead of a packaged tarball, the checkout in this very directory.
// dirty is true for modified tracked files and null when git could not say.
export async function identity(root = source) {
  const meta = await json(join(root,'package.json'))
  const version = typeof meta.version === 'string' && /^\d+\.\d+\.\d+[\w.+-]*$/.test(meta.version) ? meta.version : null
  const snapshot = sha((await json(join(root,'.crew-snapshot.json'))).sha)
  let revision = snapshot || sha(meta.gitHead), dirty = false
  // Without its own .git this is an installed copy: git would answer with the host project's commit.
  if (!revision && await lstat(join(root,'.git')).catch(() => null)) {
    try {
      revision = sha(await git(root,'rev-parse','--verify','HEAD'))
      dirty = await git(root,'status','--porcelain','--untracked-files=no').then(Boolean,() => null)
    } catch { /* A source export may have no readable git metadata. */ }
  }
  return {version,revision,snapshot:Boolean(snapshot),dirty}
}

export function formatBuild({version,revision,dirty}) {
  const name = version ?? 'unknown'
  if (!revision) return name
  return name + '+' + revision + (dirty ? '-dirty' : dirty === null ? '-unverified' : '')
}
