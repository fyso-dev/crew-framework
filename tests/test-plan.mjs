// Source checkout only. The CLI, flows and dashboard load code at runtime.
// Narrow the plan only at known boundaries and expand it for mixed changes.
import { globSync, readFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))

// These CLI checks exercise the UI through subprocesses or packaged code.
// Static imports alone miss both paths.
const uiCallers = [
  'tests/agent-context.test.mjs', 'tests/context.test.mjs', 'tests/dagu-fixture.test.mjs',
  'tests/distribution.test.mjs', 'tests/portable-context.test.mjs', 'tests/pr-feed.test.mjs',
  'tests/project.test.mjs', 'tests/roles-import.test.mjs', 'tests/supervisor-inbox.test.mjs',
  'tests/tool-maker.test.mjs',
]

function suite(patterns, checks) {
  const inventory = globSync(patterns, { cwd: root }).map(file => file.split(sep).join('/')).sort()
  const files = new Set(checks)
  const reasons = new Set()
  let full = false
  return {
    inventory,
    include(reason, ...paths) {
      reasons.add(reason)
      for (const path of paths) files.add(path)
    },
    all(reason) {
      reasons.add(reason)
      full = true
    },
    result() {
      // Node 22 treats test arguments as globs, even if that exact file exists.
      for (const file of files) {
        if (!inventory.includes(file)) this.all('missing test ' + file)
        if (/[\\*?\[\]{}()]/.test(file)) this.all('test path contains glob syntax ' + JSON.stringify(file))
      }
      if (!files.size) this.all('no tests selected')
      if (!reasons.size) reasons.add('repository checks only')
      return { full, files: full ? inventory : [...files].sort(), reasons: [...reasons] }
    },
  }
}

export function planTests({ changes, reason }) {
  const framework = suite(['tests/**/*.test.mjs', 'crew-ui/**/*.test.mjs', 'tools/**/*.test.cjs'],
    ['tests/map.test.mjs', 'tests/docs.test.mjs', 'tests/changelog.test.mjs', 'tests/test-plan.test.mjs', 'tests/changed.test.mjs'])
  const factory = suite(['factory/test/**/*.test.js', 'factory/addons/**/test/*.test.mjs'],
    ['factory/test/audit-workflow.test.js'])
  const both = why => { framework.all(why); factory.all(why) }

  let dashboard = false
  let runtime = false
  let factoryHelpers = false
  const sources = new Map()
  const readers = matches => framework.inventory.filter(file => {
    if (!sources.has(file)) sources.set(file, readFileSync(join(root, file), 'utf8'))
    return matches(sources.get(file))
  })
  if (reason || !changes.length) both(reason || 'no changes detected')
  else for (const path of changes) {
    if (/^(?:README|INDEX|AGENTS|CHANGELOG)\.md$|^docs\/(?:.+\.md|index\.yaml)$/.test(path)
        || /^changes\/(?:README|[a-z0-9][a-z0-9_-]*)\.md$/.test(path)
        || /^(?:tests(?:\/fixtures)?|crew-ui|tools|\.github\/workflows)\/INDEX\.md$/.test(path)) {
      // The plan example is executable documentation.
      if (path === 'docs/implementing-flows.md') framework.include('flow guide', 'crew-ui/stage-plan.test.mjs')
    } else if (path === 'tests/fixtures/installed-crew.mjs' || path === 'tests/fixtures/human-action.mjs') {
      // Both helpers are imported directly by their tests.
      const name = path.slice('tests/'.length)
      framework.include('isolated test fixture', ...readers(source => source.includes(name)))
    } else if (path.startsWith('tests/fixtures/')) {
      framework.all('shared test fixtures')
    } else if (framework.inventory.includes(path)) {
      framework.include('changed tests', path)
    } else if (factory.inventory.includes(path)) {
      factory.include('changed tests', path)
    } else if (/^crew-ui\/(?:scripts\/[^/]+\.js|styles\/[^/]+\.css|index\.html|dashboard-source\.mjs)$/.test(path)) {
      dashboard = true
    } else if (/^crew-ui\/factory-[^/]+\.mjs$|^factory\/(?:src\/|bin\/|package\.json$)/.test(path)) {
      both('bundled Factory integration')
    } else if (/^factory\/addons\/templates\//.test(path)) {
      factory.include('template add-on', 'factory/addons/templates/test/scaffold.test.mjs')
    } else if (/^factory\/(?:test-support|scripts|evals|docs|tasks)\//.test(path)) {
      factory.all('Factory support files')
      if (path.startsWith('factory/test-support/')) factoryHelpers = true
    } else if (/^tools\/[^/]+\.(?:mjs|cjs|py)$|^core\/roles\/[^/]+\.md$/.test(path) || path === 'crew-ui/redact.mjs') {
      // The CLI also imports dashboard redaction through tools/project-goal.
      framework.all('Framework code')
    } else if (/^crew-ui\/[^/]+\.(?:mjs|py)$/.test(path)) {
      runtime = true
    } else {
      both('shared or unclassified change ' + JSON.stringify(path))
    }
  }
  if (factoryHelpers) {
    framework.include('shared Factory fixtures', ...readers(source => source.includes('factory/test-support/')))
  }
  if (runtime) {
    framework.include('dashboard runtime and CLI callers', ...uiCallers,
      ...framework.inventory.filter(file => file.startsWith('crew-ui/')), ...readers(source => source.includes('crew-ui/')))
  } else if (dashboard) {
    // Each script or stylesheet changes the assembled page. Include consumers
    // of the template, browser checks and tests serving it over HTTP.
    framework.include('assembled dashboard', 'crew-ui/hosted-mode.test.mjs', 'tests/distribution.test.mjs',
      ...framework.inventory.filter(file => file.endsWith('-ui.test.mjs')),
      ...readers(source => /dashboard-source\.mjs|server\.mjs|index\.html|text\/html|sec-fetch-dest/.test(source)))
  }
  return { framework: framework.result(), factory: factory.result() }
}
