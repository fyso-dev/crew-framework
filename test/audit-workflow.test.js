import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const workflow = readFileSync(new URL('../.github/workflows/llmlint.yml', import.meta.url), 'utf8')
const factory = readFileSync(new URL('../.github/workflows/tests.yml', import.meta.url), 'utf8')

test('llmlint runs on PR updates with a read-only checkout of the event head', () => {
  assert.match(workflow, /^on:\n  pull_request:\n    types: \[opened, reopened, synchronize, ready_for_review, edited\]\n\n/m)
  assert.match(workflow, /^    if: \$\{\{ github\.event\.action != 'edited' \|\| github\.event\.changes\.base\.ref != null \}\}$/m)
  assert.match(workflow, /^permissions:\n  contents: read\n\n/m)
  assert.equal(workflow.match(/^\s*permissions:/gm).length, 1)
  assert.match(workflow, /^    name: llmlint rules$/m)
  assert.match(workflow, /^    timeout-minutes: 5$/m)
  assert.deepEqual(workflow.match(/^\s*- uses: .+$/gm), factory.match(/^\s*- uses: .+$/gm))
  assert.match(workflow, /ref: \$\{\{ env\.HEAD_SHA \}\}/)
  assert.match(workflow, /HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/)
  assert.match(workflow, /fetch-depth: 0\n\s+persist-credentials: false/)
  assert.match(workflow, /node-version: 24\n\s+package-manager-cache: false/)
})

test('llmlint invokes only the pinned model-free commands outside the checkout', () => {
  const [, commands] = workflow.match(
    /working-directory: \$\{\{ runner\.temp \}\}\n        env:\n          BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}\n        run: \|\n([\s\S]*?)(?=^      - )/m,
  )
  const cli = 'npx --yes @llmlint/cli@0.4.31'
  const cwd = '--cwd "$GITHUB_WORKSPACE"'
  const base = '--diff-base "$BASE_SHA"'
  const lines = commands.trim().split('\n').map(line => line.trim())
  assert.deepEqual(lines.slice(0, -3), [
    'cd "$GITHUB_WORKSPACE"',
    'for path in llmlint.yml llmlint.pr.yml oneharness.toml; do',
    'git ls-tree "$BASE_SHA" -- "$path" | grep -Eq \'^100644 blob [0-9a-f]{40}[[:space:]]\'',
    'rm -rf -- "$path"',
    'git show "$BASE_SHA:$path" > "$path"',
    'done',
    'cd - >/dev/null',
  ])
  assert.deepEqual(lines.slice(-3), [
    `${cli} validate ${cwd} --config llmlint.yml ${base}`,
    `${cli} validate ${cwd} --config llmlint.pr.yml ${base}`,
    `${cli} ${cwd} --config llmlint.pr.yml --diff ${base} --plan-only`,
  ])
  assert.doesNotMatch(workflow, /\$\{\{\s*secrets\b/)
  assert.match(workflow, />> "\$GITHUB_STEP_SUMMARY"/)
  assert.match(workflow, /solo valida las reglas y prepara el diff\. No ejecuta ningún modelo\./)
  assert.match(workflow, /estado en GitHub para el SHA del head mediante `npm run audit:prs`/)
})
