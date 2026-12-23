#!/usr/bin/env node
import { fileURLToPath, pathToFileURL } from 'node:url'
import { realpathSync } from 'node:fs'
import { basename, dirname, resolve, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { family } from './improvement.mjs'
import { phase } from './progress.mjs'

const installedLayout = ['.crew', 'toolchain', 'node_modules', '@fyso-dev', 'crew-framework', 'crew-ui']

export function etendoWorkspace(moduleUrl) {
  let current = dirname(fileURLToPath(moduleUrl))
  const legacy = resolve(current, '../..')
  if (basename(current) === 'crew-ui' && basename(dirname(current)) === 'bin') return legacy
  for (const component of [...installedLayout].reverse()) {
    if (basename(current) !== component) throw Error('Expected the Etendo Crew UI layout')
    current = dirname(current)
  }
  return current
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await run()
}

async function run() {
  const root = etendoWorkspace(import.meta.url)
  const cli = join(root,'.crew/toolchain/node_modules/@fyso-dev/crew-framework/crew.mjs')
  const [command,...args] = process.argv.slice(2)
  const ticket = process.env.CREW_SESSION ?? ''
  let index = 0
  const options = new Map()
  while (command === 'run' && ['--state-root','--cwd'].includes(args[index])) {
    const [name,value] = args.slice(index,index+2)
    if (!value?.trim() || value.startsWith('--') || options.has(name)) {
      throw Error(`Invalid Crew option: ${name}`)
    }
    options.set(name,value)
    index += 2
  }
  if (args[index] === '--') index++
  const [label,program,...parameters] = args.slice(index)
  const provider = program && basename(program)
  const scoped = command === 'run' && /^ETP-\d+$/.test(ticket) && program &&
    realpathSync(resolve(options.get('--state-root') ?? '.')) === root
  const link = scoped && (provider === 'claude' ||
    (provider === 'codex' && parameters[0] === 'exec' && parameters.includes('--json')))

  // Git global options can move the command to another repository before "push".
  const gitOptions = []
  if (provider === 'git') {
    for (let i=0; parameters[i]?.startsWith('-'); i++) {
      const option = parameters[i]
      gitOptions.push(option)
      if (['-C','-c','--config-env','--git-dir','--work-tree','--namespace','--super-prefix'].includes(option)) {
        gitOptions.push(parameters[++i] ?? '')
      }
    }
  }
  const directPush = provider === 'git' && parameters[gitOptions.length] === 'push'
  const ghWatch = provider === 'gh' && parameters[0] === 'pr' && parameters[1] === 'checks' &&
    parameters.slice(2,parameters.includes('--') ? parameters.indexOf('--') : undefined).some(arg => ['--watch','--watch=true','-w'].includes(arg))
  const phaseOperation = scoped && /:(publish|ci)$/.exec(phase(label))?.[1]
  const operation = scoped && (directPush ? 'publish' : ghWatch ? 'ci' : phaseOperation)
  let remote = ''
  if (ghWatch) {
    const ghOptions = parameters.slice(2,parameters.includes('--') ? parameters.indexOf('--') : undefined)
    for (const [i,arg] of ghOptions.entries()) {
      if (arg === '--repo' || arg === '-R') remote = ghOptions[i+1] ?? ''
      if (arg.startsWith('--repo=')) remote = arg.slice(7)
      if (arg.startsWith('-R') && arg.length > 2) remote = arg.slice(2).replace(/^=/,'')
    }
    remote ||= process.env.GH_REPO ?? ''
    remote ||= ghOptions.find(arg => /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(arg)) ?? ''
  }
  if (link || operation) {
    // These helpers only lead to "crew run", which never receives the Dagu credentials.
    for (const name of ['CREW_DAGU_URL','CREW_DAGU_USERNAME','CREW_DAGU_PASSWORD']) delete process.env[name]
    if (link) process.env.CREW_OPERATION = family(label)
    const helper = name => fileURLToPath(new URL(name, import.meta.url))
    const launch = link ? ['python3',helper('launch.py'),root,ticket,String(index),operation || '',cli,...args] : [cli,command,...args]
    const invocation = operation ? ['python3',helper('guard.py'),root,ticket,label,operation,
      resolve(options.get('--cwd') ?? '.'),remote,JSON.stringify(directPush ? gitOptions : []),...launch] : launch
    const result = spawnSync(invocation[0],invocation.slice(1),{stdio:'inherit'})
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } else {
    process.argv[1] = cli
    await import(pathToFileURL(cli))
  }
}
