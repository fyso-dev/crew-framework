// Serves the dashboard page over invented ticket states, read only.
import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

import { contentSecurityPolicy, mermaidBundle, template } from './server.mjs'
import { designSamples, operatorSample, samples } from './ticket-samples.mjs'

const page = template.replace('<!--__DEEP_CHAT__-->', '')
  .replace('<html lang="es">', '<html lang="es" data-ui="etendo" data-operator="1" data-project="0123456789abcdef">')

export async function startPreview({port = 0} = {}) {
  const waiting = new Set()
  const library = await readFile(mermaidBundle)
  const server = createServer((req, res) => {
    const send = (status, type, body, headers = {}) => {
      res.writeHead(status, {'Content-Type':type, 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':contentSecurityPolicy, ...headers})
      res.end(body)
    }
    // Held without an answer, to show an answer on its way. Nothing is read or stored.
    if (req.method === 'POST' && req.url === '/design-sending/flow-design-decision') return void req.resume()
    if (req.method !== 'GET') return send(403, 'text/plain', 'Forbidden')
    const [path, query] = req.url.split('?')
    if (/^\/[a-z-]+\/vendor\/mermaid\.min\.js$/.test(path)) return send(200, 'text/javascript; charset=utf-8', library)
    const [, name, feed] = /^\/([a-z-]+)\/(events|operator-updates|flow-design)?$/.exec(path) ?? []
    const designed = name && Object.hasOwn(designSamples, name) ? designSamples[name] : undefined
    if (!name || !(designed || Object.hasOwn(samples, name)) || (feed === 'flow-design' && !designed))
      return send(404, 'text/plain', 'Not found')
    if (!feed) return send(200, 'text/html; charset=utf-8', page)
    if (feed === 'operator-updates') {
      if (!query) return send(200, 'application/json; charset=utf-8', JSON.stringify(operatorSample))
      // Nothing changes: hold the read as long as the server does before answering that it has no news.
      const timer = setTimeout(() => { waiting.delete(timer); send(204, 'text/plain') }, 25000)
      waiting.add(timer)
      return res.on('close', () => { clearTimeout(timer); waiting.delete(timer) })
    }
    if (feed === 'flow-design') return send(200, 'application/json; charset=utf-8', JSON.stringify(designed.design))
    const body = JSON.stringify(designed?.feed ?? samples[name])
    const ETag = '"' + createHash('sha256').update(body).digest('base64url') + '"'
    if (req.headers['if-none-match'] === ETag) return send(304, 'application/json; charset=utf-8', undefined, {ETag})
    send(200, 'application/json; charset=utf-8', body, {ETag})
  })
  await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done))
  return {
    url:`http://127.0.0.1:${server.address().port}/`,
    close:() => new Promise(done => {
      for (const timer of waiting) clearTimeout(timer)
      server.close(done); server.closeAllConnections()
    }),
  }
}

/** One link per sample, opened on the conversation of its last stage. */
export const previewLinks = url => [...Object.entries(samples).map(([name, sample]) =>
  url + name + '/#ticket=DEMO-1&session=' + Object.keys(sample.instructions).at(-1)),
  ...Object.keys(designSamples).map(name => url + name + '/#ticket=DEMO-1')]

const entry = process.argv[1] && await realpath(process.argv[1]).catch(() => null)
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const {url} = await startPreview({port:Number(process.env.CREW_PREVIEW_PORT) || 55190})
  console.log('Crew preview · ' + previewLinks(url).join('\n'))
}
