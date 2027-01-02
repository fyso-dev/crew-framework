// The one place for backups of project configuration: .crew/backups/<relative path of the original>/<time>-<id>.
// `state` is the project's .crew directory. The time in the name is when the copy entered the directory.
import { randomUUID } from 'node:crypto'
import { chmod, link, lstat, mkdir, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const hour = 3600_000, day = 24 * hour
const directory = 'backups'
const copyName = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-[0-9a-f]{8}$/
const missing = error => { if (error.code !== 'ENOENT') throw error; return null }
const stamp = now => new Date(now).toISOString().replace(/[:.]/g,'-') + '-' + randomUUID().slice(0,8)

const within = (root, path) => {
  const rest = relative(root,path)
  return isAbsolute(rest) || rest === '..' || rest.startsWith('..' + sep) ? null : rest
}

// The folder of the copies of one original. A symlink anywhere on the way is refused, not followed.
async function folderFor(state, original) {
  let folder = await realpath(state)
  for (const part of [directory,...original.split(sep)]) {
    folder = join(folder,part)
    await mkdir(folder,{mode:0o700}).catch(error => { if (error.code !== 'EEXIST') throw error })
    if (!(await lstat(folder)).isDirectory()) throw Error('Unsafe backup directory: ' + folder)
  }
  return folder
}

/** Copies a regular file of .crew/ into the backups and returns the path of the copy. */
export async function backupFile(state, path, {now = Date.now} = {}) {
  const source = resolve(path)
  if (!(await lstat(source)).isFile()) throw Error('Only a regular file can be backed up: ' + source)
  const root = await realpath(state)
  const original = within(root,join(await realpath(dirname(source)),basename(source)))
  if (!original || original.split(sep)[0] === directory) throw Error('Only a file inside .crew/ can be backed up: ' + source)
  const copy = join(await folderFor(state,original),stamp(now()))
  await writeFile(copy,await readFile(source),{flag:'wx',mode:0o600})
  return copy
}

// Where agents and people have left copies beside the original. Nothing else is looked at.
const places = [['',/^(board-state|flows|workflow)\b.*\.bak/], ['agents',/.\.bak/], ['knowledge',/.\.bak/]]

/** Moves stray `*.bak*` files into the backups, keeping their content. A file written in the last hour stays. */
export async function collectBackups(state, {now = Date.now} = {}) {
  let moved = 0
  for (const [place,pattern] of places) {
    const folder = join(state,place)
    if (place && !(await lstat(folder).catch(missing))?.isDirectory()) continue
    for (const entry of await readdir(folder).catch(missing) ?? []) {
      if (!pattern.test(entry)) continue
      const source = join(folder,entry)
      const info = await lstat(source).catch(missing)
      if (!info?.isFile() || info.mtimeMs > now() - hour) continue
      const destination = join(await folderFor(state,join(place,entry.slice(0,entry.indexOf('.bak')))),stamp(now()))
      // A link never replaces a file, so nothing is overwritten.
      await link(source,destination)
      await chmod(destination,0o600)
      await unlink(source)
      moved++
    }
  }
  return moved
}

const entered = name => {
  const parts = copyName.exec(name)
  return parts ? Date.parse(parts[1] + 'T' + parts[2] + ':' + parts[3] + ':' + parts[4] + '.' + parts[5] + 'Z') : NaN
}

/** Removes the copies that are neither among the newest `backupCopies` of their original nor younger than `backupDays`. */
export async function pruneBackups(state, {backupCopies, backupDays}, {now = Date.now} = {}) {
  let removed = 0
  const walk = async folder => {
    if (!(await lstat(folder).catch(missing))?.isDirectory()) return
    const copies = []
    for (const entry of await readdir(folder,{withFileTypes:true})) {
      if (entry.isDirectory()) await walk(join(folder,entry.name))
      // Only what Crew named is ever removed.
      else if (entry.isFile() && copyName.test(entry.name)) copies.push(entry.name)
    }
    for (const name of copies.sort().reverse().slice(backupCopies)) {
      if (entered(name) >= now() - backupDays * day) continue
      await rm(join(folder,name),{force:true})
      removed++
    }
  }
  await walk(join(state,directory))
  return removed
}
