import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const root = fileURLToPath(new URL('..',import.meta.url))
const ticked = text => text?.match(/`([^`]+)`/)?.[1]

function mapProblems(text,{folders,exists}) {
  const problems = []
  const lines = text.replace(/\n+$/,'').split('\n')
  if (lines.length > 100) problems.push(`map has ${lines.length} lines, the limit is 100`)

  const pieces = new Set()
  const rest = []
  let inPieces = false
  let rows = 0
  for (const line of lines) {
    if (line.startsWith('## ')) inPieces = line.trim() === '## Pieces'
    if (!inPieces || !line.startsWith('|')) {
      rest.push(line)
      continue
    }
    const cells = line.split('|').slice(1,-1).map(cell => cell.trim())
    if (cells[0] === 'Piece' || cells.every(cell => /^:?-+:?$/.test(cell))) continue
    rows++
    const [pieceCell,,entryCell,status] = cells
    const piece = ticked(pieceCell)
    const entry = ticked(entryCell)
    if (piece) pieces.add(piece)
    else problems.push(`row without a backticked piece: ${line}`)
    if (!['live','experiment','missing'].includes(status)) problems.push(`${piece}: unknown status "${status}"`)
    if (status === 'missing') {
      if (piece && exists(piece)) problems.push(`${piece}: marked missing but exists`)
      continue
    }
    if (piece && !exists(piece)) problems.push(`${piece}: piece path does not exist`)
    if (!entry) problems.push(`${piece}: no backticked entry`)
    else if (!exists(entry)) problems.push(`${piece}: entry ${entry} does not exist`)
  }
  if (!rows) problems.push('no rows in the Pieces table')

  for (const folder of folders)
    if (!pieces.has(`${folder}/`)) problems.push(`${folder}/: top-level folder missing from the Pieces table`)

  const outside = rest.join('\n')
  for (const [,target] of outside.matchAll(/\]\(([^)\s]+)[^)]*\)/g)) {
    if (/^([a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) continue
    if (!exists(target.split('#')[0])) problems.push(`broken link: ${target}`)
  }
  for (const [,token] of outside.matchAll(/`([^`]+)`/g))
    if (folders.some(folder => token.startsWith(`${folder}/`)) && !exists(token)) problems.push(`broken path: ${token}`)
  return problems
}

test('the root INDEX.md matches the repository',() => {
  const files = execFileSync('git',['ls-files'],{cwd:root,encoding:'utf8'}).split('\n')
  const folders = [...new Set(files.filter(file => file.includes('/')).map(file => file.split('/')[0]))]
  const text = readFileSync(join(root,'INDEX.md'),'utf8')
  assert.deepEqual(mapProblems(text,{folders,exists:path => existsSync(join(root,path))}),[])
})

const paths = new Set(['tools/','tools/INDEX.md','README.md'])
const check = (text,folders = ['tools']) => mapProblems(text,{folders,exists:path => paths.has(path)})
const table = (...rows) => ['## Pieces','','| Piece | What it does | Entry | Status |','| --- | --- | --- | --- |',...rows,''].join('\n')
const tools = '| `tools/` | Modules | `tools/INDEX.md` | live |'

test('a small valid map passes, ignoring tokens that are not repo paths',() => {
  const text = table(tools,'| `later/` | Planned | - | missing |','| `soon.mjs` | Planned | `soon.mjs` | missing |')
    + '\n[README](README.md) [web](https://example.com) `npm test` `crew ui` `usesDagu` `operator-chat/project-chat.json`\n'
  assert.deepEqual(check(text),[])
})

test('each rule reports its problem',() => {
  const cases = [
    [table(tools) + '\n'.repeat(2) + 'x\n'.repeat(100),/limit is 100/],
    [table('| `tools/` | Modules | `tools/INDEX.md` | done |'),/unknown status/],
    [table(tools,'| `gone/` | Old | `README.md` | live |'),/gone\/: piece path does not exist/],
    [table('| `tools/` | Modules | `tools/gone.md` | experiment |'),/entry tools\/gone\.md does not exist/],
    [table(tools,'| `README.md` | Planned | - | missing |'),/marked missing but exists/],
    [table(),/no rows/],
    [table('| `README.md` | Guide | `README.md` | live |'),/tools\/: top-level folder missing/],
    [table(tools) + '[guide](docs/gone.md)\n',/broken link: docs\/gone\.md/],
    [table(tools) + 'See `tools/gone.mjs`.\n',/broken path: tools\/gone\.mjs/]
  ]
  for (const [text,expected] of cases) assert.match(check(text).join('\n'),expected)
})

test('a map of exactly 100 lines is accepted',() => {
  const text = table(tools)
  const lines = text.replace(/\n+$/,'').split('\n').length
  assert.deepEqual(check(text + 'x\n'.repeat(100 - lines)),[])
})
