// Only inspect the verified snapshot. Commands, recipes and CI input are data.
import {pointer} from './audit-graph.mjs'

const recipes = {make:['GNUmakefile','makefile','Makefile'], just:['justfile','Justfile','.justfile']}
const nonempty = value => typeof value === 'string' && !!value.trim()
const inspection = /(?:^|\s)(?:-h|--help|--version|--dry-run|--no-run|--list|--listTests|--list-tests|--collect-only|--co)(?:\s|$)/
function testScript(pkg) {
  const script = pkg?.scripts?.test
  return nonempty(script) && !inspection.test(script) &&
    !/^\s*(?:echo|printf|true|false|exit|:)(?:[\s;&|]|$)/.test(script) && !/\|\||[;\n]|^\s*#/.test(script)
}

// Index each file once, even if a guide repeats a command on every line.
const targets = new WeakMap()

// A missing literal recipe is conclusive only in a simple self-contained file.
// Includes, variables and generated actions can introduce additional targets.
function recipe(files,tool,target) {
  const file = recipes[tool].find(name => files.has(name))
  if (!file) return null
  const source = files.get(file)
  if (!nonempty(source)) return null
  if (!targets.has(files)) targets.set(files,new Map())
  const byTool = targets.get(files)
  const cached = byTool.get(tool)
  if (cached?.source === source) return cached.names.has(target) || cached.missing
  const names = new Set()
  let dynamic = false
  for (const line of source.split(/\r?\n/)) {
    if (/^(?:-?include|sinclude|import\??|mod\??|alias|define|if\w*)\s|^[^#\s]*[$%]/.test(line)) dynamic = true
    if (tool === 'make') {
      const literal = /^([\w./-]+(?:[ \t]+[\w./-]+)*)\s*:(?!=)/.exec(line)?.[1]
      if (literal) for (const name of literal.split(/\s+/)) names.add(name)
    } else {
      const literal = /^([\w.-]+)(?:\s[^:]*)?:(?!=)/.exec(line)?.[1]
      if (literal) names.add(literal)
    }
  }
  const missing = dynamic ? null : false
  byTool.set(tool,{source,names,missing})
  return names.has(target) || missing
}

export function checkCommand(line,files,pkg,find,i) {
  const commands = line.matchAll(/(?:^\s*|`)(npm|pnpm|yarn|bun|make|just)\s+(?:run\s+([\w.:-]+)|([\w.:-]+))\b/g)
  for (const [,tool,script,arg] of commands) {
    let valid
    if (tool === 'make' || tool === 'just') {
      valid = arg && !arg.startsWith('-') ? recipe(files,tool,arg) : null
    } else {
      if (!script && !['test','start'].includes(arg)) continue
      if (tool === 'bun' && arg === 'test') continue
      valid = !pkg || (tool === 'bun' && !script) ? null : nonempty(pkg.scripts?.[script ?? arg])
    }
    if (valid === null) find('contract-unknown')
    else if (!valid) find('broken-guide',{line:i+1,subject:pointer(tool+'/'+(script ?? arg))})
  }
}

export function hasInlineRustTest(bytes) {
  return bytes.includes('#[') && /^[ \t]*#\[(?:tokio::)?test\]/m.test(bytes.toString('utf8'))
}

const extensions = new Set(['js','py','go','java','kt','swift','cs','rs','rb','exs','php','dart'])

export function testFiles(files) {
  const kinds = new Map()
  const count = ext => kinds.set(ext,(kinds.get(ext) ?? 0)+1)
  for (const [file,content] of files) {
    if (content === '') continue
    if (file.endsWith('.rs') && content && hasInlineRustTest(content)) {
      count('rs')
      continue
    }
    if (!/(?:^|\/)(?:tests?|specs?|__tests__|e2e|cypress)\/|[._-](?:test|spec)\.[a-z]+$|(?:^|\/)tests?\.py$|(?:^|\/)test_[^/]+\.py$|Tests?\.(?:java|kt|swift|cs)$/.test(file)) continue
    if (/(?:^|\/)(?:__init__|conftest)\.py$/.test(file)) continue
    const ext = file.split('.').at(-1)
    if (/^[cm]?[jt]sx?$/.test(ext)) count('js')
    else if (extensions.has(ext)) count(ext)
  }
  return kinds
}

export function storedTestFiles(input) {
  const counts = {}
  let total = 0
  for (const [ext,n] of Object.entries(input)) {
    if (!extensions.has(ext) || !Number.isSafeInteger(n) || n < 1 || (total += n) > 20000)
      throw Error('Invalid file count')
    counts[ext] = n
  }
  return counts
}

const runners = [
  [/^(?:node --test|bun test)(?= |$)/,'js'],
  [/^(?:pytest|python3? -m (?:pytest|unittest))(?= |$)/,'py'],
  [/^go test(?= |$)/,'go'], [/^cargo test(?= |$)/,'rs'], [/^swift test(?= |$)/,'swift'],
  [/^dotnet test(?= |$)/,'cs'], [/^mix test(?= |$)/,'exs'], [/^(?:flutter|dart) test(?= |$)/,'dart'],
  [/^(?:bundle exec )?(?:rspec|rails test|rake test)(?= |$)/,'rb'], [/^(?:vendor\/bin\/)?phpunit(?= |$)/,'php'],
]

// Match only a direct command and ordinary arguments. Do not infer a check
// from a shell pipeline, a printed example or a command with a disabled test.
function isTest(command,files,pkg,kinds) {
  if (!/^[\w./:@*-]+(?: +[\w./:@*-]+)*$/.test(command) || inspection.test(command)) return false
  const has = kind => !kinds || kinds.has(kind)
  if (/^(?:npm|pnpm|yarn|bun) (?:run )?test$/.test(command) && testScript(pkg)) return has('js')
  const recipeCall = /^(make|just) (test|tests|check|verify)$/.exec(command)
  if (recipeCall) return (!kinds || kinds.size > 0) && recipe(files,recipeCall[1],recipeCall[2]) === true
  const [tool,...args] = command.split(/ +/)
  // Only accept switches known not to consume the following task name.
  // A flag's argument (e.g. 'help --task test') is not a test invocation.
  if (['gradle','./gradlew','gradlew'].includes(tool)) {
    if (args.some(arg => arg.startsWith('-') && !['--no-daemon','--continue','--stacktrace','--parallel','--offline','--info','--quiet','--rerun-tasks','-q'].includes(arg))) return false
    return (has('java') || has('kt')) &&
      args.some(arg => /^(?:[\w.-]*:)*(?:test|test(?:Debug|Release)UnitTest|[a-z]\w*Test(?:s|Unit|Integration)?)$/.test(arg))
  }
  if (['mvn','./mvnw','mvnw'].includes(tool)) {
    if (args.some(arg => arg.startsWith('-') && !['-B','-q','--batch-mode','--quiet','--no-transfer-progress'].includes(arg))) return false
    return (has('java') || has('kt')) && args.some(arg => ['test','verify'].includes(arg))
  }
  if (tool === 'go' && args.some(arg => ['-c','-n','-list','-h','-help'].includes(arg))) return false
  return runners.some(([expression,kind]) => has(kind) && expression.test(command))
}

export function checkSelf(files,pkg,see,find,kinds = testFiles(files)) {
  const lines = (files.get('AGENTS.md') ?? '').split(/\r?\n/)
  for (const [i,line] of lines.entries()) {
    if (/\b(?:do not|don't|never|avoid|skip|no ejecutar|no usar)\b/i.test(line)) continue
    const plain = line.trim().replace(/^(?:[-*] |\$ )?/,'').replace(/^(?:run|execute|use|ejecutar) +/i,'')
    if (isTest(plain,files,pkg,kinds)) return see('self-check','AGENTS.md',i+1)
    for (const [,command] of line.matchAll(/`([^`]+)`/g))
      if (isTest(command.trim(),files,pkg,kinds)) return see('self-check','AGENTS.md',i+1)
  }
  find('tests-unknown')
}

// Read only direct children at the conventional two-space indentation.
// A literal block, nested input or env value can never become a sibling step.
// Ambiguous YAML (aliases, flow maps, expressions as commands) stays open.
function blocks(lines) {
  const result = []
  for (const line of lines) {
    if (line.startsWith('  ')) {
      if (!result.length) return []
      result.at(-1).body.push(line.slice(2))
    } else if (/^\s/.test(line)) return []
    else result.push({head:line,body:[]})
  }
  return result
}
const field = (items,key) => items.find(({head}) => head === key+':')?.body ?? []
const guarded = items => items.some(({head}) => /^(?:(?:if|continue-on-error|<<) *:|['"])/.test(head))
const plainRun = head => /^run: +(.+)$/.exec(head)?.[1]

function actions(yaml,check) {
  const on = field(yaml,'on')
  if (!on.length && !yaml.some(({head}) => /^on: +[\w[\]]/.test(head))) return {}
  const cron = field(blocks(on),'schedule').some(line => /^- cron: +.+/.test(line))
  let tests = false, schedule = false
  for (const job of blocks(field(yaml,'jobs'))) {
    const properties = blocks(job.body)
    if (!/^[\w-]+:$/.test(job.head) || guarded(properties) ||
        !properties.some(({head}) => /^runs-on: +[\w.-]+$/.test(head))) continue
    let checkout = false
    for (const step of blocks(field(properties,'steps'))) {
      if (!step.head.startsWith('- ')) continue
      const parts = blocks([step.head.slice(2),...step.body])
      if (guarded(parts)) continue
      const calls = parts.filter(({head}) => /^(?:uses|run):/.test(head))
      if (calls.length !== 1 || calls[0].body.length) continue
      const {head} = calls[0]
      if (/^uses: +actions\/checkout@[\w./-]+$/.test(head)) {
        const inputs = parts.filter(part => /^with *:/i.test(part.head))
        const options = blocks(field(inputs,'with'))
        checkout = !inputs.length || (inputs.length === 1 && options.length > 0 &&
          options.every(({head}) => /^[\w-]+:/.test(head) && !/^repository:/i.test(head)))
      }
      const cmd = plainRun(head)
      if (cmd && checkout && check(cmd)) tests = true
      if (cron && cmd && /^(?:codex exec|claude -p|(?:node crew\.mjs|crew) evolve)(?: |$)/.test(cmd)) schedule = true
    }
  }
  return {tests,schedule}
}

function otherCi(file,yaml,check) {
  if (file === '.gitlab-ci.yml') {
    // A literal GitLab job with the normal automatic checkout.
    if (yaml.some(({head}) => /^(?:include|variables|workflow|default|before_script):/.test(head))) return false
    return yaml.some(job => {
      const props = blocks(job.body)
      return /^[\w-]+:$/.test(job.head) && !props.some(({head}) =>
        /^(?:extends|allow_failure|rules|only|except|when|variables|<<):/.test(head)) &&
        field(props,'script').some(line => line.startsWith('- ') && check(line.slice(2)))
    })
  }
  const selected = new Set()
  for (const workflow of blocks(field(yaml,'workflows'))) {
    const props = blocks(workflow.body)
    if (props.some(({head}) => /^(?:when|unless|triggers):/.test(head))) continue
    for (const line of field(props,'jobs')) if (/^- [\w-]+$/.test(line)) selected.add(line.slice(2)+':')
  }
  return blocks(field(yaml,'jobs')).some(job => {
    if (!selected.has(job.head)) return false
    const steps = field(blocks(job.body),'steps')
    const start = steps.indexOf('- checkout')
    return start >= 0 && steps.slice(start+1).some(line => line.startsWith('- run: ') && check(line.slice(7)))
  })
}

export function checkCi(files,pkg,remote,see,find) {
  const check = command => isTest(command,files,pkg)
  let tests, schedule = false, configured = false
  for (const [file,raw] of files) {
    const github = /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)
    if (!github && !['.gitlab-ci.yml','.circleci/config.yml'].includes(file)) {
      if (/^(?:Jenkinsfile|(?:azure-pipelines|bitbucket-pipelines|\.travis|\.buildkite\/.+)\.ya?ml)$/.test(file)) configured = true
      continue
    }
    configured = true
    if (!nonempty(raw)) continue
    const lines = raw.split(/\r?\n/).map(line => line.trimEnd()).filter(line => line && !/^\s*#/.test(line))
    if (lines.some(line => /^\s*(?:<<:|---|\.\.\.)/.test(line) || line.includes('\t'))) continue
    const yaml = blocks(lines)
    if (github) {
      const result = actions(yaml,check)
      if (result.tests) tests = '.github/workflows'
      if (result.schedule) schedule = true
    } else if (otherCi(file,yaml,check)) tests ??= file
  }
  if (schedule) see('upkeep','.github/workflows')
  else find('schedule-unknown')
  if (remote) see('fresh-copy','Git')
  else find('no-remote')
  if (tests) see('fresh-copy',tests)
  else find(configured ? 'ci-unknown' : 'no-ci')
  if (files.has('package.json') && (!pkg || typeof pkg !== 'object' || Array.isArray(pkg))) find('package-unknown')
  if (Object.keys({...pkg?.dependencies,...pkg?.devDependencies,...pkg?.optionalDependencies}).length) {
    const lock = ['package-lock.json','npm-shrinkwrap.json','yarn.lock','pnpm-lock.yaml','bun.lock','bun.lockb']
      .find(name => files.has(name) && files.get(name) !== '')
    if (lock) see('fresh-copy',lock)
    else find('lockfile-missing')
  }
}
