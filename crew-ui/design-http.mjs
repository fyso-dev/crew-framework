// The routes of the design page: read a design, answer, approve, publish, restore, discard, and start a task from a
// requirement. It also serves the read of a plan stage's plan, under the same rules. This is the only way past a design. No MCP tool approves, answers as the owner, restores, discards or
// closes a request. Every reply is worded in Spanish (design-messages.mjs), never with the engine's own text.
import {designMessage} from './design-messages.mjs'
import * as flowApi from './flows.mjs'
import {authenticateHumanBrowser} from './human-action-browser.mjs'
import {validAnswer} from './human-wait.mjs'
import {issueConfig} from './issue-origin.mjs'
import {dismissNewTask, newTask, openRequests, requirementOf} from './new-task.mjs'
import {identityPattern, uuidPattern} from './operator.mjs'
import {identityOf, localPeer, originFor} from './request-boundary.mjs'
import {flowReason} from './ticket-status.mjs'

export const designPath = /^\/(?:flow-design(?:\?|$)|flow-design-decision$|flow-plan(?:\?|$)|new-task$|new-task-dismiss$)/

const fields = {answer:['text'], approve:['sha256','issueDigest'], publish:[], restore:[], discard:[]}
// A reload drops what was typed and not sent. Loading the project in another tab renews the session too.
const expired = 'Recarga la página del proyecto para decidir desde Crew. Si tienes texto sin enviar, cópialo antes, ' +
  'o abre el proyecto en otra pestaña y vuelve a intentar aquí.'
// A request only gets as far as the engine on a server that takes decisions, so there what refuses it is the record a
// hosted server of the project left. Starting this server removes that record.
const turnedOff = 'Un servidor alojado de este proyecto desactivó las decisiones desde el navegador, así que no se puede ' +
  'empezar un diseño. Reinicia este servidor para volver a habilitarlas.'
// There is no terminal command for a design, unlike the other decisions.
const approvalsOff = 'Las decisiones desde el navegador están desactivadas en este servidor, y un diseño solo se decide ' +
  'desde la página.'
const strings = (body, keys) => keys.every(key => body[key] === undefined || typeof body[key] === 'string')
const hex = /^[a-f0-9]{64}$/
const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const only = (value, keys) => Object.keys(value).every(key => keys.includes(key))

// The rules of /flow-approval, and a browser on top: an agent's or a script's request is refused. This is a
// browser-origin boundary, not authentication against a local shell.
function fromThePage(req, host, post) {
  const origin = originFor(req, host)
  const site = req.headers['sec-fetch-site']
  const agent = req.headers['user-agent'] ?? ''
  const single = name => req.headersDistinct[name]?.length === 1
  if (!localPeer(req) || !single('host') ||
      !single('x-crew-request') || req.headers['x-crew-request'] !== 'approval') return false
  if (Object.keys(req.headers).some(key => key !== 'x-crew-request' && /^(?:x-|mcp-|authorization$|forwarded$)/.test(key) &&
      // The login proxy of hosted mode adds these three.
      !(identityOf(req) && /^x-forwarded-(?:for|host|proto)$/.test(key))))
    return false
  if (!agent.startsWith('Mozilla/') || /(?:mcp|codex|claude|crew-agent|openai)/i.test(agent)) return false
  if (req.headers.origin !== undefined && (!single('origin') || req.headers.origin !== origin)) return false
  // A browser sends no origin with a same-origin read, so the read proves it with Sec-Fetch-Site.
  if (!post) return site === 'same-origin'
  return (!site || site === 'same-origin') && req.headers.origin === origin && single('content-type') &&
    String(req.headers['content-type']).split(';')[0].trim() === 'application/json'
}

/** `services` are in-process fixtures: the issue origin of a test. A request cannot choose them. */
export function createDesignRoutes({workspace, state, adapters, services = {}}) {
  const {origin} = services
  // A path inside the project is named from its root.
  const word = (text, fallback) => designMessage(String(text).replaceAll(workspace + '/', ''), fallback)

  /** The requests that did not reach a flow, and the tracker where a person can look for their issue. */
  async function openTasks() {
    const requests = await openRequests({state})
    if (!requests.length) return undefined
    const config = await issueConfig(state).catch(() => null)
    const {provider, project, repo} = config ?? {}
    return {requests, ...(provider ? {tracker:{provider, ...(project ? {project} : {}), ...(repo ? {repo} : {})}} : {})}
  }

  async function view(task) {
    const design = await flowApi.designView(state, task, origin ? {origin} : {})
    const {publishError, planError, issueError} = design
    // Only to show it first in the conversation: without its record the design is read the same.
    const requirement = design.issue && await requirementOf({state, task, key:design.issue.key}).catch(() => undefined)
    return {...design, ...(requirement ? {requirement} : {}),
      ...(publishError ? {publishError:{...publishError, message:word(publishError.message, 'No se pudo publicar el plan.')}} : {}),
      ...(planError ? {planError:word(planError, 'No se pudo leer el plan.')} : {}),
      ...(issueError ? {issueError:word(issueError, 'No se pudo leer el ticket.')} : {})}
  }

  // `person` is who the login proxy of hosted mode signed in, recorded with what they decided.
  async function decide({task, attemptId, action, text, sha256, issueDigest}, person) {
    const run = await ({
      answer:() => flowApi.answerDesign({state, task, attemptId, text, person}),
      approve:() => flowApi.approveDesign({state, task, attemptId, sha256, issueDigest, origin, person}),
      publish:() => flowApi.publishDesign({state, task, attemptId, origin}),
      restore:() => flowApi.restoreDesign({state, task, attemptId, person}),
      discard:() => flowApi.discardDesign({state, task, attemptId, person}),
    })[action]()
    const {status, reason, publishError} = run
    // Blocked, or still in design with the plan unpublished, is not a success. The page is told which.
    return {task, status,
      ...(status === 'blocked' ? {reason:flowReason(reason) !== reason ? flowReason(reason)
        : word(reason, 'El flujo quedó bloqueado.')} : {}),
      ...(status === 'waiting-human' && publishError ? {publishError:{...publishError,
        message:word(publishError.message, 'No se pudo publicar el plan.')}} : {})}
  }

  function decision(body) {
    // hasOwn alone would take ['answer'] for "answer", and then skip the checks of that action.
    if (!record(body) || typeof body.action !== 'string' || !Object.hasOwn(fields, body.action) ||
        !only(body, ['task','attemptId','action', ...fields[body.action]]))
      return 403
    const {task, attemptId, action, text, sha256, issueDigest} = body
    // Only a discard may name no attempt: a design can stop before it ever ran.
    if (typeof task !== 'string' || !identityPattern.test(task) || !(typeof attemptId === 'string' && uuidPattern.test(attemptId) ||
        action === 'discard' && attemptId === null)) return 'Pedido inválido.'
    if (action === 'answer' && !validAnswer(text)) return 'Escribe una respuesta de hasta 4000 bytes.'
    if (action === 'approve' && !(typeof sha256 === 'string' && hex.test(sha256) &&
        (issueDigest === undefined || typeof issueDigest === 'string' && hex.test(issueDigest)))) return 'Pedido inválido.'
  }

  function request(body) {
    if (!record(body) || !only(body, ['requestId','requirement','issue','flow','continue','confirmedIssue'])) return 403
    const {requestId, confirmedIssue} = body
    // Without an id the engine would take this for the operator.
    if (typeof requestId !== 'string' || !strings(body, ['requirement','issue','flow']) ||
        ![undefined, true].includes(body.continue) || ![undefined, true, false].includes(confirmedIssue))
      return 'Pedido inválido.'
  }

  async function start({requestId, requirement, issue, flow, continue:resume, confirmedIssue}, person) {
    try {
      const {note, ...result} = await newTask({workspace, state, requirement, issue, flow, requestId, confirmedIssue, origin,
        adapters:await adapters(), person, env:process.env, ...(resume ? {continue:requestId} : {})})
      return result
    } catch (error) {
      // What the request left behind, so the page can offer the ways to finish it.
      const open = await openTasks().catch(() => undefined)
      const left = open?.requests.find(item => item.requestId === requestId)
      error.detail = {...(typeof error.code === 'string' && !error.code.startsWith('E') ? {code:error.code} : {}),
        ...(error.code === 'unconfirmed_issue' ? {issue:error.issue} : {}),
        ...(left ? {request:left, ...(open.tracker ? {tracker:open.tracker} : {})} : {})}
      throw error
    }
  }

  // `failed` is what a route says when the engine's reason has no wording of its own.
  const posts = {
    '/flow-design-decision':{limit:32768, check:decision, run:decide, signed:true},
    '/new-task':{limit:131072, check:request, run:start, failed:'No se pudo crear la tarea. Revisa la configuración del ' +
      'proyecto en .crew y los pedidos sin terminar antes de volver a intentar.'},
    '/new-task-dismiss':{signed:true, limit:4096, failed:'No se pudo cerrar el pedido. Actualiza la página y vuelve a intentar.',
      run:({requestId, issue}, person) => dismissNewTask({state, requestId, issue, person}), check:body => {
      if (!record(body) || !only(body, ['requestId','issue'])) return 403
      if (typeof body.requestId !== 'string' || !strings(body, ['issue']))
        return 'Pedido inválido.'
    }},
  }

  async function handle(req, send, host) {
    const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
    const [path] = req.url.split('?')
    const post = posts[path]
    if (!fromThePage(req, host, Boolean(post))) { req.resume(); return json(403, {error:'Forbidden'}) }
    if (req.method !== (post ? 'POST' : 'GET')) { req.resume(); return json(405, {error:'Method not allowed'}) }
    // As a flow approval: in hosted mode a design decision also needs the browser session of the same person.
    const person = identityOf(req)
    // A server that takes no decisions from the browser could never decide the design, so none is requested.
    if (path === '/new-task' && person && !person.approvals) {
      req.resume()
      return json(403, {error:word(flowApi.undecidable)})
    }
    const unsigned = () => person && !authenticateHumanBrowser({workspace, state, origin:originFor(req, host), req})
    const refuseUnsigned = () => json(403, {error:person.approvals ? expired : approvalsOff})
    if (post?.signed && unsigned()) {
      req.resume()
      return refuseUnsigned()
    }
    try {
      if (!post) {
        const query = new URLSearchParams(req.url.slice(path.length))
        const task = query.get('task')
        if ([...query.keys()].join() !== 'task' || !identityPattern.test(task)) return json(400, {error:'Pedido inválido.'})
        return json(200, path === '/flow-plan' ? await flowApi.stagePlanView(state, task) : await view(task))
      }
      const chunks = []; let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size <= post.limit) chunks.push(chunk)
        else if (size > 1024 * 1024) { req.destroy(); return }
      }
      if (size > post.limit) return json(413, {error:'El pedido es demasiado largo.'})
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return json(400, {error:'Pedido inválido.'}) }
      const refused = post.check(body)
      if (refused) return refused === 403 ? json(403, {error:'Forbidden'}) : json(400, {error:refused})
      // Tying a request to an issue that does not look like its own is a decision too.
      if (body.confirmedIssue && unsigned()) return refuseUnsigned()
      return json(200, await post.run(body, person?.user))
    } catch (error) {
      // Worded with or without a status: a plain Error of the engine carries the reason too. Unknown text is never shown.
      const unread = 'No se pudo leer el ' + (path === '/flow-plan' ? 'plan' : 'diseño') + '. Vuelve a intentar.'
      return json(error.status ?? 500, {...error.detail,
        error:word(error.message, post ? post.failed : unread)
          .replace(word(flowApi.undecidable), turnedOff)})
    }
  }
  return {handle, openTasks}
}
