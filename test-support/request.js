import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { writeFakeCli } from './fake-cli.js'

export const cli = fileURLToPath(new URL('../bin/crew.js', import.meta.url))
export const proposal = { title: 'Update the catalog', files: ['src/catalogo.js'], criteria: ['The catalog has the new item.'] }
export const scope = { allow: ['src/**'], deny: ['src/private/**'], protected: ['test/**', 'package.json'] }

export function fixture(t, { answer = JSON.stringify(proposal), task } = {}) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'crew-request-test-')))
  const root = join(temp, 'repo')
  const bin = join(temp, 'bin')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(bin)
  const env = {
    ...process.env, PATH: bin + delimiter + process.env.PATH, REQUEST_TEST: temp, TMPDIR: temp,
    GIT_CONFIG_GLOBAL: join(temp, 'global'), GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  writeFileSync(join(root, 'src/catalogo.js'), 'base\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Baseline')
  writeFileSync(join(root, 'private.env'), 'private')
  writeFileSync(join(temp, 'answer'), answer)
  writeFileSync(join(temp, 'project.json'), JSON.stringify({ task: task ?? {
    scope, checks: [[process.execPath, '-e', '']], workflow: { mode: 'auto' },
  } }))
  writeFakeCli(join(bin, 'codex'), String.raw`
const fs = require('node:fs')
const dir = process.env.REQUEST_TEST
let prompt = ''
process.stdin.setEncoding('utf8').on('data', text => { prompt += text })
process.stdin.on('end', async () => {
  const role = prompt.startsWith('Propose the scope') ? 'scope'
    : prompt.startsWith('Review this checked candidate') ? 'reviewer'
    : process.argv.includes('read-only') ? 'planner' : 'worker'
  fs.appendFileSync(dir + '/agents.log', JSON.stringify({ role, prompt, args: process.argv.slice(2), cwd: process.cwd(), files: fs.readdirSync('.') }) + '\n')
  while (role === 'scope' && fs.existsSync(dir + '/hold')) await new Promise(done => setTimeout(done, 20))
  while (role === 'worker' && fs.existsSync(dir + '/hold-worker')) await new Promise(done => setTimeout(done, 20))
  if (role === 'worker') fs.appendFileSync('src/catalogo.js', 'edited\n')
  const text = { scope: fs.readFileSync(dir + '/answer', 'utf8'), planner: 'Edit the catalog', reviewer: '{"verdict":"approved","findings":[]}' }[role]
  if (text) console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3 } }))
})
`)
  const children = []
  t.after(async () => {
    for (const name of ['hold', 'hold-worker']) rmSync(join(temp, name), { force: true })
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL')
    // A detached request may still be finishing.
    for (let poll = 0; poll < 200 && existsSync(join(root, '.git/crew-requests')); poll++) {
      if (!rows().some(row => ['scoping', 'starting', 'active'].includes(row.status))) break
      await delay(50)
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
  })
  const options = { cwd: root, env, encoding: 'utf8', timeout: 30_000 }
  const crew = (...args) => spawnSync(process.execPath, [cli, ...args], options)
  const module = new URL('../src/request.js', import.meta.url).href
  const rows = id => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { readRequests } from ${JSON.stringify(module)}
console.log(JSON.stringify(await readRequests(process.argv[1], process.argv[2])))`, join(root, '.git/crew-runs'), ...(id ? [id] : [])], options)
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  return {
    temp, root, git, crew, rows,
    config: join(temp, 'project.json'),
    request: (id, goal = 'Add an item to the catalog') => crew('request', join(temp, 'project.json'), id, goal),
    // An agent can still be writing the last line.
    agents: () => existsSync(join(temp, 'agents.log'))
      ? readFileSync(join(temp, 'agents.log'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [],
    async until(check) {
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        if (await check()) return
        await delay(20)
      }
      assert.fail('Timed out')
    },
    async ui(settings = {}) {
      const socket = join(temp, 'ui.sock')
      const child = spawn(process.execPath, [cli, 'ui'], {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, CREW_UI_SOCKET: socket, CREW_UI_ORIGIN: 'https://crew.example.test', CREW_UI_ADMIN_USERS: 'alice', ...settings },
      })
      children.push(child)
      let output = ''
      for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { output += text })
      await this.until(() => output.includes('Interfaz lista') || child.exitCode !== null)
      return {
        child, socket, output: () => output,
        call: (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
          request({ socketPath: socket, path, method, headers: {
            host: 'crew.example.test', 'remote-user': 'alice',
            ...(method === 'POST' && { origin: 'https://crew.example.test', 'x-crew-request': '1' }), ...headers,
          } }, response => {
            let text = ''
            response.setEncoding('utf8').on('data', part => { text += part })
            response.on('end', () => resolve({
              status: response.statusCode, headers: response.headers, text,
              body: response.headers['content-type'].startsWith('application/json') ? JSON.parse(text) : null,
            }))
          }).on('error', reject).end()
        }),
      }
    },
    mcp() {
      const child = spawn(process.execPath, [cli, 'mcp', join(temp, 'project.json')], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] })
      children.push(child)
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', text => { stderr += text })
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      let id = 0
      const read = async () => {
        const { value, done } = await lines.next()
        assert.ok(!done, stderr)
        return JSON.parse(value)
      }
      const send = message => child.stdin.write((typeof message === 'string' ? message : JSON.stringify(message)) + '\n')
      const rpc = async (method, params) => {
        send({ jsonrpc: '2.0', id: ++id, method, params })
        const response = await read()
        assert.equal(response.id, id)
        return response
      }
      return {
        child, send, read, rpc,
        async tool(name, input) {
          const { result } = await rpc('tools/call', { name, arguments: input })
          const [{ text }] = result.content
          return result.isError ? { error: text } : JSON.parse(text)
        },
      }
    },
  }
}
