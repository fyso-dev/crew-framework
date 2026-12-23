// The diagrams of a plan: the vendored library, what of a diagram's source reaches it, and how the server hands it out.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {diagramLimits, diagramRenderers, diagramSource, drawDiagram, mermaidConfig} from './plan-diagrams.mjs'
import {startUi, template} from './server.mjs'

const vendor = name => new URL('./vendor/mermaid/' + name, import.meta.url)

test('the vendored Mermaid is the pinned, unmodified npm file and carries its licenses', async () => {
  const bundle = await readFile(vendor('mermaid.min.js'))
  assert.equal(createHash('sha512').update(bundle).digest('hex'), '7a61453d878f8a395fe7cda5914c6ba051611e44e7b33f47bde9a50c0e22d534b61be2d7d761d534ca023a710fdb1fd0baef2bb5c5d728d3a714b5a8c88d94cb')
  assert.match(await readFile(vendor('LICENSE'), 'utf8'), /MIT License[\s\S]*Knut Sveidqvist/)
  assert.match(await readFile(vendor('THIRD_PARTY_NOTICES'), 'utf8'), /Pele/)
  assert.match(await readFile(vendor('THIRD-PARTY-LICENSES.txt'), 'utf8'), /d3@7[\s\S]*dompurify@3[\s\S]*elkjs@[\s\S]*Eclipse Public License/)
  assert.match(await readFile(vendor('README.md'), 'utf8'), /mermaid@12\.4\.1/)
  // Too large to inline: the page holds the loader and none of the library.
  assert.ok(!template.includes('__esbuild_esm_mermaid_nm'))
  assert.match(template, /fetch\('vendor\/mermaid\.min\.js'\)/)
})

test('a diagram cannot configure Mermaid: directives and front matter are removed, and the settings are locked', () => {
  const body = 'flowchart LR\n  A --> B'
  for (const source of [
    '%%{init: {"securityLevel":"loose"}}%%\n' + body,
    '%%{\n  init: {"securityLevel":"loose"}\n}%%\n' + body,
    '%%{init: {}}%%\n---\nconfig:\n  securityLevel: loose\n---\n' + body,
    '\n---\r\nconfig:\r\n  themeCSS: "x"\r\n---\r\n' + body,
    '---\na: 1\n---\n---\nconfig:\n  securityLevel: loose\n---\n' + body,
  ]) assert.equal(diagramSource(source).trim(), body, source)
  for (const source of ['%%{init: {"securityLevel":"loose"}\n' + body, '%%%%{x}%%{init: 1}\n' + body, '%%%{{init}}%%' + body])
    assert.ok(!diagramSource(source).includes('%%{'), source)
  // Comments and a rule inside the diagram are left as they are.
  assert.equal(diagramSource('erDiagram\n  %% note\n  A ||--o{ B : has'), 'erDiagram\n  %% note\n  A ||--o{ B : has')
  assert.equal(mermaidConfig.securityLevel, 'strict')
  assert.equal(mermaidConfig.htmlLabels, false)
  for (const key of ['secure', 'securityLevel', 'htmlLabels', 'flowchart', 'themeCSS', 'themeVariables', 'fontFamily', 'dompurifyConfig', 'maxTextSize', 'maxEdges'])
    assert.ok(mermaidConfig.secure.includes(key), key)
})

test('Mermaid is one entry of the renderers, and a renderer that never ends is given up', async () => {
  assert.deepEqual(Object.keys(diagramRenderers), ['mermaid'])
  assert.ok(diagramLimits.source && diagramLimits.count)
  await assert.rejects(drawDiagram(() => new Promise(() => {}), 'x', 5), /too long/)
})

test('the library is served as a script behind the checks of the other reads, and the policy gives it no new source', async t => {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'crew-diagrams-')))
  const previous = {...process.env}
  for (const name of ['CREW_UI_SOCKET', 'CREW_UI_ORIGIN', 'CREW_UI_ADMIN_GROUP', 'CREW_UI_ADMIN_USERS', 'CREW_UI_APPROVALS']) delete process.env[name]
  Object.assign(process.env, {CREW_UI_PORT:'0', CREW_SCHEDULER:'0', CREW_THREAD_SUMMARIES:'0', CLAUDE_CONFIG_DIR:join(workspace, 'claude'), CODEX_HOME:join(workspace, 'codex')})
  await mkdir(join(workspace, '.crew'))
  await writeFile(join(workspace, '.crew', 'live.log'), '')
  const server = await startUi(join(workspace, '.crew', 'live.log'))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key]
    Object.assign(process.env, previous)
    await rm(workspace, {recursive:true, force:true})
  })
  if (!server.listening) await new Promise(done => server.once('listening', done))
  const {port} = server.address()
  const get = (path, headers = {}) => new Promise((done, fail) => request({host:'127.0.0.1', port, path, headers}, res => {
    const chunks = []
    res.on('data', chunk => chunks.push(chunk))
    res.on('end', () => done({status:res.statusCode, headers:res.headers, body:Buffer.concat(chunks)}))
  }).on('error', fail).end())
  const served = await get('/vendor/mermaid.min.js', {'sec-fetch-site':'same-origin'})
  assert.equal(served.status, 200)
  assert.equal(served.headers['content-type'], 'text/javascript; charset=utf-8')
  assert.deepEqual(served.body, await readFile(vendor('mermaid.min.js')))
  assert.equal((await get('/vendor/mermaid.min.js', {'sec-fetch-site':'cross-site'})).status, 403)
  assert.equal((await get('/vendor/mermaid.min.js', {host:'crew.example.test'})).status, 403)
  for (const path of ['/vendor/mermaid/LICENSE', '/vendor/../server.mjs', '/vendor/mermaid.min.js?x=1'])
    assert.equal((await get(path)).status, 404, path)
  const policy = (await get('/')).headers['content-security-policy']
  assert.match(policy, /script-src 'unsafe-inline';/)
  assert.match(policy, /img-src data:;/)
  assert.doesNotMatch(policy, /unsafe-eval|https?:/)
})
