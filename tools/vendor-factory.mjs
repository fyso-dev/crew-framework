#!/usr/bin/env node
// Replaces factory/ with a package built by `npm run package` in Crew Factory. Usage: node tools/vendor-factory.mjs <package directory>
// The package names its commit and checksum, and factory/manifest.json pins every vendored file.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {basename, join, relative, sep} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

export function fileHashes(root) {
  return Object.fromEntries(readdirSync(root,{recursive:true,withFileTypes:true}).filter(entry => !entry.isDirectory())
    .map(entry => join(entry.parentPath,entry.name)).filter(path => path !== join(root,'manifest.json'))
    .map(path => [relative(root,path).split(sep).join('/'),sha256(readFileSync(path))]).sort(([a],[b]) => a < b ? -1 : 1))
}

function vendor(source) {
  const {version, commit, sha256:expected, file} = JSON.parse(readFileSync(join(source,'crew.json'),'utf8'))
  if (basename(file) !== file || !/^[a-f0-9]{40}$/.test(commit)) throw Error('Invalid Crew Factory package manifest')
  const archive = join(source,file)
  if (sha256(readFileSync(archive)) !== expected) throw Error('The Crew Factory package does not match its checksum')
  const repository = fileURLToPath(new URL('..',import.meta.url)), target = join(repository,'factory')
  // Beside the target, so the last step is a rename in one file system.
  const work = mkdtempSync(join(repository,'.factory-'))
  try {
    execFileSync('tar',['-xzf',archive,'-C',work])
    const unpacked = join(work,'package')
    writeFileSync(join(unpacked,'manifest.json'),JSON.stringify({version,commit,package:expected,files:fileHashes(unpacked)},null,2) + '\n')
    if (existsSync(target)) renameSync(target,join(work,'previous'))
    renameSync(unpacked,target)
  } finally { rmSync(work,{recursive:true,force:true}) }
  console.log('factory/ now holds Crew Factory ' + version + ' at ' + commit)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv.length !== 3) throw Error('Usage: node tools/vendor-factory.mjs <package directory>')
  vendor(process.argv[2])
}
