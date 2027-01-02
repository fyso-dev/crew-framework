import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dashboardSource } from './dashboard-source.mjs'
import { bindOwned, bindRuns, linkListeners } from './links.mjs'
import { progress } from './progress.mjs'
import { recentMetrics, metricsSummary } from './context.mjs'
import { projectContextMetrics, projectImprovements } from './improvement.mjs'
import { projectRoles } from './lifecycle.mjs'
import { createServer } from 'node:http'
import { lstat, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { claudeEvents } from './claude.mjs'
import { crewFiles, crewCatalog } from './crew.mjs'
import { bounded } from './redact.mjs'
import { codexConversations } from './transcripts.mjs'
import { maxBytes, operatorTask, projectBindings, recentLines, row } from './operator-task.mjs'
import { readHeartbeats } from '../tools/run-liveness.mjs'
import { enqueueQuestion, InboxRequestError, listQuestions, questionTicket, readQuestion } from '../tools/supervisor-inbox.mjs'

import { trackCrewChanges } from './changes.mjs'
import { controlJob, drainOperatorJobs, listJobs as operatorJobs, submitJob, waitForOperatorJobs } from './operator-jobs.mjs'
import { operatorUpdates, operatorThread } from './operator-updates.mjs'
import { createSummarizer } from './operator-summary.mjs'
import { chatSessions, groupedTaskView, flowCatalog, consumeUiActions, developmentRoles, identityPattern, maxText, ownedSessions, readRegistry, readUiState, runOperatorChat, sanitizeUiState, ticketPattern, uiThreads, uuidPattern, workspaceId, writeUiState } from './operator.mjs'
import { claudeProjectsRoot, readRunCwds, readyLaunchTickets, sessionPlacement, within } from './placement.mjs'
import { createDesignRoutes, designPath } from './design-http.mjs'
import { designMessage } from './design-messages.mjs'
import { relocateSession } from './recovery.mjs'
import { createAgentSummaries } from './agent-summary.mjs'
import { createTicketWorktree } from './worktree-action.mjs'
import { clearStaleTask, reconcileLocks, taskLocks } from './task-locks.mjs'
import { launchProjectSession } from './launch.mjs'
import { createAdapterRegistry, loadAdapters } from './launch-adapters.mjs'
import { runnerMonitor } from './runner-version.mjs'
import { formatBuild, identity as buildIdentity } from '../tools/build-identity.mjs'
import * as flowApi from './flows.mjs'
import {factoryCatalogRoles, factoryRolePrompts} from './factory-state.mjs'
import { setTaskStatus } from './task-status.mjs'
import { inspectionBindingChanges, inspectionEventLinks, inspectionRegistryOwners, taskInspectionInputs, taskInspectionRequest } from './task-inspection.mjs'
import { archiveSession, archiveSessions, archiveView, restoreSession, restoreSessions } from './session-archive.mjs'
import { createDispatcher, schedulePreview, startScheduler } from './scheduler.mjs'
import { deliveryQueue } from './delivery-chain.mjs'
import { declareDaguService, delegated, externalDagu } from './dagu-external.mjs'
import { serveDaguRequests } from './dagu-requests.mjs'
import { projectDagu } from './dagu-service.mjs'
import { withoutIssueToken } from './issue-origin.mjs'
import { readStewardAudit } from './steward-audit.mjs'
import { projectStatusUrl, readProjectStatus } from './project-status.mjs'
import { readFactoryConfiguration } from './factory-configuration.mjs'
import { validId as validBoardItem } from './board-policy.mjs'
import * as humanActionStore from './human-actions.mjs'
import { actionable, idPattern as humanActionId, publicAction, publicQueue, summarize as summarizeHumanActions } from './human-action-view.mjs'
import { copyCliPrefix, manualCommand, openHumanActionTerminal, TerminalUnavailable } from './human-action-terminal.mjs'
import { decideHumanActionInBrowser, retryHumanAction, reviewHumanAction } from './human-action-web.mjs'
import { authenticateHumanBrowser, issueHumanBrowserSession } from './human-action-browser.mjs'
import { flowReason } from './ticket-status.mjs'
import { autopilotStatus, kickAutopilot, requestContinue, setSwitch, startAutopilot } from './autopilot.mjs'
import { currentActor } from './human-action-store.mjs'
import { decisionListPath, decisionListSelector, listHumanActionDecisions } from './human-action-decisions.mjs'
import { createCostsReader } from './costs-reader.mjs'
import { admit, hostedConfig, hostedSettings, identityOf, listenHosted, localPeer, originFor } from './request-boundary.mjs'
import {fallback, logOnce} from './log-once.mjs'

// The Markdown module is inlined so the page stays a single script under the CSP.
const markdown = (await readFile(new URL('./markdown.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '')
const ticketStatus = (await readFile(new URL('./ticket-status.mjs', import.meta.url), 'utf8')).replace(/^(?:import .*\n|export )/gm, '')
const factoryPage = (await readFile(new URL('./factory-card.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '')
const costsSummary = (await readFile(new URL('./costs-summary.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '')
const conversations = (await readFile(new URL('./conversations.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '')
const operatorChat = (await readFile(new URL('./operator-chat.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '')
const planDiagrams = (await readFile(new URL('./plan-diagrams.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '')
const catalogModules = await Promise.all(['catalog-presenter', 'catalog-view', 'catalog-controller'].map(async name =>
  (await readFile(new URL('./' + name + '.mjs', import.meta.url), 'utf8')).replace(/^export /gm, '')))
// The vendored diagram library is not inlined: the page reads it when a plan has a diagram (see vendor/mermaid/README.md).
export const mermaidBundle = new URL('./vendor/mermaid/mermaid.min.js', import.meta.url)
// Inline code only. Images only from data: URLs, which is how a diagram of a plan is shown.
export const contentSecurityPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
export const template = dashboardSource
  .replace('/*__MARKDOWN__*/', () => markdown)
  .replace('/*__CATALOG__*/', () => catalogModules.join('\n'))
  .replace('/*__PLAN_DIAGRAMS__*/', () => planDiagrams)
  .replace('/*__OPERATOR_CHAT__*/', () => operatorChat)
  .replace('/*__TICKET_STATUS__*/', () => ticketStatus)
  .replace('/*__FACTORY_CARD__*/', () => factoryPage)
  .replace('/*__COSTS_SUMMARY__*/', () => costsSummary)
  .replace('/*__CONVERSATIONS__*/', () => conversations)
// Read once when the server loads, so it names the code it started with and not what the checkout holds later.
const crewBuild = await buildIdentity().then(({version,revision,dirty}) =>
  ({version,revision,label:formatBuild({version,revision,dirty})}),() => null)
const message = /^MODEL (\S+) MESSAGE (.*)$/

async function recentEvents(log, {etendo}) {
  return (await recentLines(log)).slice(-2000).flatMap(line => {
    const parts = row.exec(line)
    if (!parts) return []
    const [, time, session, identity, action, detail] = parts
    const chat = message.exec(detail)
    if (!chat && action === 'say') return []
    const requested = identity.startsWith('requested_by=')
    const execution = requested && /^(?:START|END|FAIL)\b/.test(detail) &&
      / execution=([a-f0-9-]{36})$/.exec(detail)
    return [{time, session, agent:identity.replace(/^requested_by=/, ''), action,
      ...(execution ? {executionId:execution[1]} : {}),
      ...(!etendo && requested ? {requested} : {}),
      ...(!etendo && action === 'listen' && !requested ? {provider:'Codex'} : {}),
      type:chat ? 'message' : 'activity', model:chat?.[1] ?? null, text:bounded(chat?.[2] ?? (execution ? detail.slice(0,execution.index) : detail), 16000)}]
  })
}

const identityPart = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/
export async function projectOptimization(state, events) {
  const scope = {etendo:false}
  const tickets = progress(events.filter(event => event.requested),scope)
  const turns = new Map()
  for (const event of events) {
    if (event.action !== 'listen' || event.type !== 'activity') continue
    const usage = /^USAGE input=(\d+) output=(\d+)$/.exec(event.text)
    if (!usage) continue
    const [input,output] = usage.slice(1).map(Number)
    const entry = turns.get(event.session) ?? {session:event.session, turns:0, input:0, output:0}
    if (![input+entry.input,output+entry.output].every(Number.isSafeInteger)) continue
    entry.turns++
    entry.input += input
    entry.output += output
    turns.set(event.session,entry)
  }
  let metrics = []
  let previous = []
  const directory = resolve(state,'optimization')
  const folder = resolve(directory,'context')
  const dir = await lstat(directory).catch(fallback('optimization directory', null))
  if (dir?.isDirectory() && !(dir.mode & 0o022)) {
    const contextDir = await lstat(folder).catch(fallback('context metrics directory', null))
    if (contextDir?.isDirectory() && !(contextDir.mode & 0o077)) {
      try { metrics = recentMetrics(folder) } catch { /* No readable project metrics. */ }
    }
    try {
      const file = await open(resolve(directory,'improvements.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await file.stat()
        if (stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o022) && stat.size <= maxBytes) {
          const buffer = Buffer.alloc(stat.size)
          const {bytesRead} = await file.read(buffer)
          const stored = JSON.parse(buffer.subarray(0,bytesRead).toString('utf8'))
          const counts = sample => sample && Object.fromEntries(['runs','hits','failures','seconds']
            .filter(key=>Number.isFinite(sample[key])).map(key=>[key,sample[key]]))
          if (Array.isArray(stored)) previous = stored.filter(plan=>typeof plan?.key === 'string' &&
            plan.key.split('/').every(part=>identityPart.test(part)) &&
            typeof plan.kind === 'string' && identityPart.test(plan.kind) &&
            Number.isFinite(plan.created) && Number.isFinite(plan.before?.hits) && Array.isArray(plan.tickets))
            .map(({id,key,kind,title,action,created,closed,status,before,after,tickets})=>({
              id:typeof id === 'string' ? bounded(id,200) : undefined,key,kind,title:bounded(title,200),action:bounded(action,400),
              created,closed:Number.isFinite(closed) ? closed : undefined,status:typeof status === 'string' ? bounded(status,40) : undefined,
              before:counts(before),after:counts(after),
              tickets:tickets.filter(ticket=>typeof ticket === 'string' && identityPart.test(ticket)),
            }))
        }
      } finally { await file.close() }
    } catch { /* No readable project trials. */ }
  }
  const {runs,reads,...advice} = projectContextMetrics(metrics)
  const summary = metricsSummary([...runs,...reads])
  const context = {...summary,...advice,native:runs.filter(run=>run.filter.startsWith('crew-')).length,
    full:runs.filter(run=>run.filter === 'full').length,net:summary.raw-summary.sent-summary.recovered}
  const {plans,coverage} = projectImprovements(tickets,events,runs,previous)
  return {context, reports:[], improvements:plans, coverage, turns:[...turns.values()], observedAt:events.at(-1)?.time}
}

async function optimizationReports(log) {
  const directory = resolve(dirname(log), 'optimization')
  async function load(name) {
    try {
      const file = await open(resolve(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.size > maxBytes) return null
        return JSON.parse(await file.readFile('utf8'))
      } finally { await file.close() }
    } catch (error) { logOnce('optimization report', error); return null }
  }
  const names = await readdir(directory).catch(fallback('optimization reports', []))
  const tickets = names.filter(name => /^ETP-\d+\.json$/.test(name))
  const reports = await Promise.all(tickets.map(async name => {
    const report = await load(name)
    if (!report || !Array.isArray(report.findings)) return null
    return {
      ticket:name.slice(0,-5), time:report.time,
      sessions:report.audit?.sessions?.length,
      findings:report.findings.map(item => ({
        id:item.id, agent:bounded(item.agent ?? '', 100), provider:item.provider,
        first:item.firstObservedInput, peak:item.peakObservedInput,
        evidence:bounded(item.evidence ?? '', 256), action:bounded(item.action ?? '', 512), check:bounded(item.check ?? '', 300),
      })),
    }
  }))
  const status = await load('status.json')
  const context = metricsSummary(recentMetrics(resolve(directory,'context')))
  const improvements = await load('improvements.json')
  const delivery = await load('delivery-report.json')
  return { context, delivery, improvements:improvements ?? [], checkedAt:status?.checkedAt, reports:reports.filter(Boolean).sort((a,b) => String(b.time).localeCompare(String(a.time))) }
}

function linkLaunches(events, launches, available) {
  const active = new Map()
  return events.map(event => {
    const phase = /^(START|END|FAIL)\b/.exec(event.text)?.[1]
    if (event.type !== 'activity' || !phase) return event
    if (event.run || event.boundId) {
      return available.has(event.session + '/' + event.boundId) ? {...event, conversationId:event.boundId} : event
    }
    const key = JSON.stringify([event.session, event.agent, event.action, event.executionId])
    const running = active.get(key) ?? []
    if (phase === 'START') {
      const id = launches.get(event)
      running.push(id)
      active.set(key, running)
      return id ? {...event, conversationId:id} : event
    }
    if (running.length > 1) {
      // The completion order of overlapping runs is unknown.
      running.fill(null)
    }
    const id = running.shift()
    if (!running.length) active.delete(key)
    return id ? {...event, conversationId:id} : event
  })
}

const runFile = promisify(execFile);
const reviewLinkSyncs = new Set()
const reviewLink = {
  pull: /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/,
  issue: /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9]\d*$/,
}
const reviewLinkLimit = 30
const reviewLinkJsonLimit = 64 * 1024

function reviewLinks(value, pattern) {
  if (typeof value !== 'string' || value.length > reviewLinkJsonLimit) return []
  let links
  try { links = JSON.parse(value) } catch { return [] /* Stored links that are not JSON are ignored. */ }
  if (!Array.isArray(links)) return []
  const exact = new Set()
  for (const link of links) {
    if (typeof link === 'string' && link.length <= 512 && pattern.exec(link)?.[0] === link &&
        !link.split('/').some(part => part === '.' || part === '..')) exact.add(link)
    if (exact.size === reviewLinkLimit) break
  }
  return [...exact]
}

function reviewNote(value) {
  const note = bounded(value, 4000)
  // bounded adds a truncation notice outside its content budget.
  return note.length <= 4000 ? note : bounded(value, 3940)
}

async function reviewQueueControl(state) {
  const file = resolve(state, 'sessions', 'review-queue.sqlite');
  const script = await lstat(resolve(state, 'tools', 'review-queue.py')).catch(fallback('review queue script', null));
  const metadata = await lstat(file).catch(fallback('review queue database', null));
  if (!script?.isFile() || !metadata?.isFile() || metadata.nlink !== 1 || (metadata.mode & 0o077)) return null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, {readOnly:true});
    try {
      return {paused:Boolean(db.prepare('SELECT paused FROM queue_control WHERE id=1').get()?.paused)};
    } finally { db.close(); }
  } catch (error) { logOnce('review queue control', error); return null; }
}

async function reviewQueue(state) {
  const folder = resolve(state, 'sessions');
  const file = resolve(folder, 'review-queue.sqlite');
  if (!(await lstat(folder).catch(fallback('review queue folder', null)))?.isDirectory()) return [];
  const metadata = await lstat(file).catch(fallback('review queue database', null));
  if (!metadata?.isFile() || metadata.nlink !== 1 || (metadata.mode & 0o077)) return [];
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file, {readOnly:true});
    try {
      const columns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map(column => column.name));
      const verdict = columns.has('verdict') ? 'verdict' : "'unreviewed' AS verdict";
      const stopRequested = columns.has('stop_requested') ? 'stop_requested' : '0 AS stop_requested';
      const pullRequests = columns.has('pull_requests') ? 'pull_requests' : 'NULL AS pull_requests';
      const githubIssues = columns.has('github_issues') ? 'github_issues' : 'NULL AS github_issues';
      return db.prepare(`SELECT ticket, status, priority, note, ${verdict}, ${stopRequested}, ${pullRequests}, ${githubIssues} FROM tasks
        ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'checkpoint' THEN 1 WHEN 'done' THEN 3 ELSE 2 END,
        priority, id`).all().filter(row => /^ETP-[0-9]+$/.test(row.ticket))
        .map(({ticket,status,priority,note,verdict,stop_requested,pull_requests,github_issues}) =>
          ({ticket,status,priority,note:reviewNote(note),verdict,stopRequested:Boolean(stop_requested),
            pullRequests:reviewLinks(pull_requests,reviewLink.pull), githubIssues:reviewLinks(github_issues,reviewLink.issue)}));
    } finally { db.close(); }
  } catch (error) { logOnce('review queue', error); return []; }
}

function startReviewLinkSync(server, {workspace, state, etendo, dev}) {
  if (!etendo || dev || process.env.NODE_TEST_CONTEXT || process.env.CREW_ETENDO_LINK_SYNC === '0') return
  const lifecycle = new AbortController()
  const tools = resolve(state,'tools'), sessions = resolve(state,'sessions')
  const script = resolve(tools,'review-queue.py'), file = resolve(sessions,'review-queue.sqlite')
  const trusted = async (path, directory) => {
    const info = await lstat(path)
    return (directory ? info.isDirectory() : info.isFile() && info.nlink === 1) &&
      info.uid === process.getuid?.() && !(info.mode & 0o022)
  }
  const sync = async () => {
    if (lifecycle.signal.aborted || reviewLinkSyncs.has(workspace)) return
    reviewLinkSyncs.add(workspace)
    try {
      if (await realpath(state) !== resolve(workspace,'.crew') ||
          !(await Promise.all([trusted(state,true), trusted(tools,true), trusted(sessions,true),
            trusted(script,false), trusted(file,false)])).every(Boolean) ||
          !await reviewQueueControl(state) || lifecycle.signal.aborted) return
      await runFile('python3',[script,'sync-links'],
        {cwd:workspace,env:await withoutIssueToken(state,process.env),timeout:55000,maxBuffer:4096,signal:lifecycle.signal})
    } catch (error) { logOnce('review link sync', error) /* Previously synchronized links stay. */ }
    finally { reviewLinkSyncs.delete(workspace) }
  }
  const timer = setInterval(sync,5 * 60 * 1000).unref()
  server.once('close', () => {
    clearInterval(timer)
    lifecycle.abort()
  })
  void sync()
}

function uiPort() {
  const raw = process.env.CREW_UI_PORT ?? '55124'
  const port = Number(raw)
  if (!/^\d+$/.test(raw) || port > 65535) throw Error('Invalid CREW_UI_PORT')
  return port
}

// The configured port may be unset or 0. Bind each operator to the server
// that launched it, even when more than one server shares this process.
// A hosted server has no TCP port, so the processes it spawns get none and cannot call back.
const uiEnv = (port, statusUrl) => ({
  ...process.env,
  ...(port ? {CREW_UI_PORT:String(port)} : {}),
  ...(statusUrl ? {CREW_MCP_PROJECT_STATUS_URL:statusUrl} : {}),
})

// Hosted settings are read once. Removing them keeps the socket path and origin out of every process Crew starts.
function takeHostedConfig() {
  const config = hostedConfig(process.env)
  if (config) for (const key of hostedSettings) delete process.env[key]
  return config
}

// A design is decided only in the browser: each project records whether its latest server takes decisions there.
const recordDecisions = (state, hosted) => flowApi.recordBrowserDecisions(state, !hosted || hosted.approvals)
  .catch(() => console.error('Crew: could not record whether this server takes browser decisions'))

const forbidden = (req,res) => { req.resume(); res.writeHead(403,{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}).end() }
const approvalsOff = 'Las decisiones desde el navegador están desactivadas en este servidor. Usa la terminal del propietario.'

const escapeHtml = text => text.replace(/[&<>"']/g, character => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[character])

// A project queue is independent of its scheduled tasks. Polling chat history never starts work.
function operatorQueue(options) {
  let pending
  const resume = () => {
    pending ??= drainOperatorJobs(options)
      .catch(fallback('operator queue drain')).finally(() => { pending = undefined })
  }
  const timer = setInterval(resume, 30000).unref()
  resume()
  return () => { clearInterval(timer); return pending }
}

// Service overrides are in-process fixtures only. HTTP requests cannot select them.
async function createProjectUi(logPath, {etendo = false, mode, transcriptRoots = [], navigation = '', projectMount = '', devVersion, drainSignal, schedulerControl, operatorHeartbeatMs = 60000, humanActionServices, inspectionServices, designServices, designOff, lifetime, observation} = {}) {
  const log = resolve(logPath)
  const state = dirname(log)
  const workspace = await realpath(resolve(state,'..'))
  const roots = [workspace]
  for (const path of transcriptRoots) {
    const root = await realpath(path)
    if (!(await stat(root)).isDirectory()) throw Error('Expected a transcript root directory')
    roots.push(root)
  }
  const runnerVersion = runnerMonitor(workspace,{etendo,dev:Boolean(devVersion)})
  const scanChanges = trackCrewChanges(state)
  const readCosts = createCostsReader({state})
  const identity = createHash('sha256').update(JSON.stringify([workspace,etendo,mode,[...new Set(roots)].sort()])).digest('base64url')
  // The operator is a project agent: Etendo projects and every project opened through the global picker in Claude mode.
  const operator = mode === '--claude' && (etendo || Boolean(navigation))
  const project = workspaceId(workspace)
  const schedulerRunning = () => schedulerControl?.().running ?? (mode === '--claude' && process.env.CREW_SCHEDULER !== '0')
  const poll = operator && operatorUpdates({workspace,state})
  // Short descriptions of agent sessions (a cheap model, rate-limited). CREW_THREAD_SUMMARIES=0 turns it off.
  const agentSummaries = mode === '--claude' && process.env.CREW_THREAD_SUMMARIES !== '0' ? createAgentSummaries({state,signal:lifetime}) : null
  // Loaded on the first launch: trusted adapters come only from the environment of whoever started Crew, as for the MCP.
  let registry
  const launchAdapters = () => registry ??= loadAdapters(process.env.CREW_LAUNCH_ADAPTERS ?? '')
    .then(adapters => createAdapterRegistry({etendo, adapters}))
    .catch(error => { registry = undefined; throw error })
  // Session names this project's own records mention: only those can be archived.
  async function knownSessions() {
    const events = await recentEvents(log,{etendo})
    await readHeartbeats(state,events)
    const names = new Set([...events.map(event => event.session), ...Object.keys(await readRegistry(state)),
      ...[...(await projectBindings(state)).values()].map(binding => binding.session)])
    return {names, live:new Set(events.filter(event => event.live).map(event => event.session))}
  }
  const page = template.replace('<html lang="es">', '<html lang="es" data-ui="' +
    (etendo ? 'etendo' : mode ? 'project-transcripts' : 'project') + '"' + (operator ? ' data-operator="1" data-project="' + project + '"' : '') + '>')
    .replace('<title>Crew · Etendo AI</title>', () => {
      const projectName = observation ? observation.name : etendo ? 'Etendo AI' : navigation ? basename(workspace) : ''
      return '<title>Crew' + (projectName ? ' · ' + escapeHtml(projectName) : '') + '</title>'
    })
    .replace('<small>Etendo AI</small>', '<!-- crew-projects -->')
    .replace('<html lang="es"', observation ? '<html lang="es" data-observer' : '<html lang="es"')
    .replace('<html lang="es"', navigation ? '<html lang="es" data-global-ui' + (devVersion ? ' data-dev-version="' + devVersion + '"' : '') : '<html lang="es"')
  // Placement of every observed Etendo session against its ticket worktree. "unknown" stays unknown (no recorded directory).
  const placementCache = new Map()
  async function placementReport() {
    const runs = await readRunCwds(state)
    const claudeRoot = claudeProjectsRoot({...process.env})
    const worktreeReady = await readyLaunchTickets(workspace)
    const seen = new Map()
    for (const event of recentMarkers) seen.set(event.sessionId, event)
    for (const [ticket, entry] of Object.entries(await readRegistry(state))) for (const id of entry.dev ?? []) if (!seen.has(id)) seen.set(id, {session:ticket, sessionId:id})
    const placements = {}
    for (const [id, event] of seen) {
      if (!ticketPattern.test(event.session ?? '')) continue
      const key = id + '|' + (event.cwd ?? '')
      const cached = placementCache.get(key)
      if (cached && Date.now() - cached.at < 5000) { placements[id] = cached.value; continue }
      const placement = await sessionPlacement({workspace, state, ticket:event.session, sessionId:id, runs, claudeRoot, nativeCwd:event.cwd}).catch(fallback('session placement', null))
      if (!placement) continue
      const value = {ticket:event.session, state:placement.state, path:placement.path, source:placement.source, ...(placement.conflict ? {conflict:true} : {})}
      placementCache.set(key, {at:Date.now(), value})
      if (placementCache.size > 500) placementCache.delete(placementCache.keys().next().value)
      placements[id] = value
    }
    return {worktreeReady, placements}
  }
  let recentMarkers = []
  // Liveness of the shared task locks for the page (read only; a ps call per lock, so at most every 2 seconds).
  let locksCache = {at:0, value:[]}
  async function lockReport() {
    if (Date.now() - locksCache.at > 2000) locksCache = {at:Date.now(), value:(await taskLocks(state).catch(fallback('task locks', []))).map(({name, kind, ticket, state:lock, cause, pid, sessionId, agent, cwd, lockedAt}) => ({name, kind, ticket, state:lock, cause, pid, sessionId, agent, cwd, lockedAt}))}
    return locksCache.value
  }
  // The page uses a scoped review before it can record a decision or request a fallback terminal.
  // The store module is part of core and imported statically: a broken install fails loudly instead of hiding the panel.
  const humanActions = humanActionServices?.actions ?? humanActionStore
  const openTerminal = humanActionServices?.openTerminal ?? openHumanActionTerminal
  let humanQueueCache = {at:0, value:null}
  async function humanActionQueue({fresh = false} = {}) {
    if (!fresh && Date.now() - humanQueueCache.at < 1000) return humanQueueCache.value
    let value = null
    try { value = publicQueue(await humanActions.listHumanActions({workspace, state})) } catch (error) { logOnce('human action queue', error) /* No queue is reported. */ }
    humanQueueCache = {at:Date.now(), value}
    return value
  }
  const design = createDesignRoutes({workspace, state, adapters:launchAdapters, services:designServices})
  const handoffs = new Map()
  let handingOff = false
  // The same request, origin and browser-session checks as a decision on a human action.
  async function autopilotRoute(req, send, host) {
    const origin = originFor(req,host)
    const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
    const resume = req.url === '/human-actions/autopilot/continue'
    const post = resume || req.method === 'POST'
    const single = name => req.headersDistinct[name]?.length === 1
    if (!localPeer(req) || !single('host') || !single('x-crew-request') ||
        req.headers['x-crew-request'] !== 'human-actions' || req.headers['sec-fetch-site'] !== 'same-origin' ||
        (req.headers.origin !== undefined ? !single('origin') || req.headers.origin !== origin : post) ||
        (post && (!single('content-type') || String(req.headers['content-type']).split(';')[0].trim() !== 'application/json'))) {
      req.resume(); return json(403, {error:'Forbidden'})
    }
    if (req.method !== (post ? 'POST' : 'GET')) { req.resume(); return json(405, {error:'Method not allowed'}) }
    const view = async () => operator ? {...await autopilotStatus(state),running:schedulerRunning()} : {available:false}
    try {
      if (!post) { req.resume(); return json(200, await view()) }
      if (!operator) { req.resume(); return json(404, {error:'El piloto automático no está disponible en este servidor.'}) }
      if (identityOf(req)?.approvals === false) { req.resume(); return json(403, {error:approvalsOff}) }
      if (!authenticateHumanBrowser({workspace,state,origin,req})) {
        req.resume(); return json(403, {error:'Recarga la página del proyecto para decidir desde Crew.', reload:true})
      }
      const chunks = []; let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 1024) { req.destroy(); return }
        chunks.push(chunk)
      }
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return json(400, {error:'Pedido inválido.'}) }
      const field = resume ? 'key' : 'enabled'
      if (!body || Object.keys(body).join() !== field || typeof body[field] !== (resume ? 'string' : 'boolean'))
        return json(400, {error:'Pedido inválido.'})
      const person = identityOf(req)?.user
      const by = person ? {user:person,uid:null} : currentActor()
      if (resume) {
        const before = await view()
        await requestContinue(state,body.key,by)
        // A pass now rather than at the next minute, so that the click shows. Switched off, it waits for «Iniciar».
        await kickAutopilot(state)
        return json(200, {...await view(),passes:before.passes})
      } else {
        const before = await view()
        if (body.enabled && !before.available) return json(409, {error:'Falta .crew/autopilot.json.'})
        await setSwitch(state,body.enabled,by)
        if (body.enabled) {
          // A pass now rather than at the next minute. A wait after a failure still holds.
          const kicked = await kickAutopilot(state)
          const after = await view()
          return json(200, {...after,passes:before.passes,immediate:kicked && !after.error?.waiting})
        }
      }
      return json(200, await view())
    } catch (error) {
      return json(error.status ?? 500, {error:error.status ? error.message : 'No se pudo completar la acción.'})
    }
  }
  async function humanActionRoute(req, send, host) {
    const origin = originFor(req,host)
    const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
    const history = req.url.split('?',1)[0] === decisionListPath
    const post = req.url !== '/human-actions' && !history
    const webReview = req.url === '/human-actions/review'
    const webDecision = req.url === '/human-actions/decide'
    const webRetry = req.url === '/human-actions/retry'
    const single = name => req.headersDistinct[name]?.length === 1
    // Loopback and origin are request boundaries in addition to browser session and review checks on web decisions.
    if (!localPeer(req) || !single('host') || !single('x-crew-request') ||
        req.headers['x-crew-request'] !== 'human-actions' || req.headers['sec-fetch-site'] !== 'same-origin' ||
        (req.headers.origin !== undefined ? !single('origin') || req.headers.origin !== origin : post) ||
        (post && (!single('content-type') || String(req.headers['content-type']).split(';')[0].trim() !== 'application/json'))) {
      req.resume(); return json(403, {error:'Forbidden'})
    }
    if (req.method !== (post ? 'POST' : 'GET')) { req.resume(); return json(405, {error:'Method not allowed'}) }
    if (history) {
      req.resume()
      const selector = decisionListSelector(req.url)
      if (!selector) return json(400,{error:'Indica una tarea o conversación para leer sus decisiones.'})
      try { return json(200,{decisions:await listHumanActionDecisions({workspace,state},selector)}) }
      catch { return json(503,{error:'No se pudo leer el historial de decisiones.'}) }
    }
    if (!post) {
      const queue = await humanActionQueue({fresh:true})
      if (!queue) return json(503, {error:'No se pudo leer la cola de acciones.'})
      const summary = summarizeHumanActions(queue)
      const cliPrefix = summary.pending ? await copyCliPrefix(workspace) : undefined
      return json(200, {enabled:true,...summary,omitted:queue.omitted,actions:queue.actions,cliPrefix,
        decisionAvailable:Boolean(authenticateHumanBrowser({workspace,state,origin,req})),approvalsDisabled:identityOf(req)?.approvals === false,helpAvailable:operator})
    }
    const limit = webDecision ? 4096 : 1024
    const chunks = []; let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size <= limit) chunks.push(chunk)
      else if (size > 64 * 1024) { req.destroy(); return }
    }
    if (size > limit) return json(413, {error:'El pedido es demasiado largo.'})
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return json(400, {error:'Pedido inválido.'}) }
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        typeof body.id !== 'string' || !humanActionId.test(body.id) || (!webRetry && !['run', 'reject'].includes(body.decision)))
      return json(400, {error:'Pedido inválido.'})
    const fields = Object.keys(body).sort().join()
    if (webReview || webDecision || webRetry) {
      if (identityOf(req)?.approvals === false) return json(403,{error:approvalsOff})
      const revision = typeof body.revision === 'string' && /^[\w-]{22}$/.test(body.revision)
      if (webRetry ? fields !== 'id,revision' || !revision : webReview ? fields !== 'decision,id,revision' || !revision :
        !['decision,id,token','decision,id,note,token'].includes(fields) || typeof body.token !== 'string' || !/^[\w-]{43}$/.test(body.token) ||
        (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 500 || body.note.includes('\0'))))
        return json(400,{error:'Pedido inválido.'})
      const context = {workspace,state,origin,etendo,operator,env:uiEnv(req.socket.localPort),req}
      try {
        if (webReview || webRetry) {
          const queue = await humanActionQueue({fresh:true})
          if (!queue) return json(503,{error:'No se pudo leer la cola de acciones.'})
          if (summarizeHumanActions(queue).revision !== body.revision) return json(409,{error:'La cola cambió. Revisa la acción actual.'})
          if (webReview) return json(200,await reviewHumanAction({...context,listedDigest:queue.digests.get(body.id)},body))
          const retried = await retryHumanAction(context,body)
          humanQueueCache.at = 0
          return json(200,retried)
        }
        const {status,action,run} = await decideHumanActionInBrowser(context,body)
        humanQueueCache.at = 0
        json(status,{action})
        // The response is complete, but the enclosing DEV handler remains tracked until execution finishes.
        await run?.().catch(fallback('browser decision run'))
        humanQueueCache.at = 0
        return
      } catch (error) {
        if ([403,409,429].includes(error.status)) return json(error.status,{error:error.message})
        return json(503,{error:'No se pudo completar la decisión.'})
      }
    }
    if (fields !== 'decision,id') return json(400,{error:'Pedido inválido.'})
    const {id, decision} = body
    // The record is read fresh from this project's store by ID, so an action of another project or a stale list cannot match.
    let action
    try { action = publicAction(await humanActions.getHumanAction({workspace, state, id})) } catch (error) { logOnce('human action read', error) /* Unknown or unreadable. */ }
    if (action?.id !== id) return json(404, {error:'La acción no existe en este proyecto.'})
    if (!actionable(action)) return json(409, {error:'La acción ya no está pendiente.'})
    if (handingOff || Date.now() - (handoffs.get(id) ?? 0) < 15000)
      return json(429, {error:'Ya se pidió una terminal para esta acción. Revisa las ventanas abiertas.'})
    handingOff = true
    handoffs.set(id, Date.now())
    if (handoffs.size > 100) handoffs.delete(handoffs.keys().next().value)
    try {
      await openTerminal({workspace, id, decision})
      return json(200, {opened:true})
    } catch (error) {
      handoffs.delete(id)
      return json(503, {error:'No se pudo abrir una terminal local.', code:error instanceof TerminalUnavailable ? error.code : 'failed',
        manual:manualCommand(id, decision)})
    } finally { handingOff = false }
  }
  async function readCrewFeed({linkRuns = true} = {}) {
    const recentCrew = await recentEvents(log,{etendo})
    await readHeartbeats(state,recentCrew)
    const allCrew = etendo && linkRuns ? await bindRuns(recentCrew,state) : recentCrew
    // Archived sessions leave the feed before anything is derived from it. The records themselves stay as they are.
    const {archived, hidden} = await archiveView(state, new Set(allCrew.filter(event => event.live).map(event => event.session)))
    const visible = event => !hidden.has(event.session)
    const crew = allCrew.filter(visible)
    return {archived, hidden, visible, allCrew, crew}
  }
  const flowAndQueue = () => Promise.all([
    flowApi.flowViews(state).catch(fallback('flow views', null)),
    etendo ? reviewQueue(state) : [],
  ])
  const readsCodex = mode === '--codex' || (etendo && mode === '--claude')
  const readsClaude = mode === '--claude'
  const codexOwners = bindings => new Map([...bindings].map(([id, binding]) => [id,binding.session]))
  async function projectFeed() {
    const {archived, hidden, visible, allCrew, crew} = await readCrewFeed()
    const [runs, queue] = await flowAndQueue()
    const factoryOnly = etendo && await readFile(resolve(state,'factory.json'),'utf8')
      .then(JSON.parse).then(config => config.factoryOnly === true).catch(fallback('factory settings', false))
    const factoryBindings = new Map()
    for (const run of runs ?? []) {
      if (!run.factory || hidden.has(run.task)) continue
      for (const request of [...run.factory.previous,run.factory]) {
        for (const session of request.sessions ?? []) {
          const id = session.id.toLowerCase()
          if (factoryBindings.has(id)) { factoryBindings.set(id,null); continue }
          factoryBindings.set(id,{id,session:run.task,agent:session.agent,factoryCwd:session.cwd,at:session.at,starts:new Set()})
        }
      }
    }
    const hasCodex = (!factoryOnly && readsCodex) || factoryBindings.size > 0
    const empty = {events:[], usage:{}, instructions:{}}
    const codexRoot = process.env.CODEX_HOME && resolve(process.env.CODEX_HOME, 'sessions')
    const claudeRoot = process.env.CLAUDE_CONFIG_DIR && resolve(process.env.CLAUDE_CONFIG_DIR, 'projects')
    // The registry, without the operator's own conversations: those are not tickets or project sessions.
    const owned = readsClaude ? await ownedSessions(state,workspace,{projectChat:false}) : undefined
    const providerScope = etendo ? {owned} : {generic:true, owned}
    const project = hasCodex ? {roots:etendo ? [workspace] : roots,bindings:factoryOnly ? new Map() : await projectBindings(state)} : undefined
    for (const [id,binding] of factoryBindings) {
      if (binding && !project.bindings.has(id)) project.bindings.set(id,binding)
    }
    const worktrees = resolve(workspace,'worktrees')
    const codex = hasCodex ? await codexConversations(worktrees,codexRoot || undefined,crew,{project}) : empty
    const historicalCodex = new Map()
    if (!factoryOnly && readsCodex && etendo) {
      // An existing ticket worktree association wins over a conflicting project binding.
      const historical = await codexConversations(worktrees,codexRoot || undefined,crew)
      const exactMarkers = new Map(codex.events.filter(event => event.marker).map(event => [event.sessionId,event.session]))
      const conflicts = new Set()
      for (const event of historical.events) {
        const id = event.sessionId?.toLowerCase()
        if (!event.marker) continue
        historicalCodex.set(id,event.session)
        if (exactMarkers.has(id) && exactMarkers.get(id) !== event.session) conflicts.add(id)
      }
      codex.events = codex.events.filter(event => !conflicts.has(event.sessionId))
      for (const id of conflicts) {
        exactMarkers.delete(id)
        delete codex.usage[id]
        delete codex.instructions[id]
      }
      codex.events.push(...historical.events.filter(event => !exactMarkers.has(event.sessionId?.toLowerCase())))
      codex.usage = {...historical.usage,...codex.usage}
      codex.instructions = {...historical.instructions,...codex.instructions}
      for (const id of new Set([...Object.keys(codex.usage), ...Object.keys(codex.instructions)])) {
        if (!hidden.has(exactMarkers.get(id.toLowerCase()))) continue
        delete codex.usage[id]
        delete codex.instructions[id]
      }
      codex.limits = historical.limits
    }
    if (!etendo && readsClaude) bindOwned(crew,owned)
    const claude = readsClaude && !factoryOnly
      ? await (inspectionServices?.claudeEvents ?? claudeEvents)(workspace,crew,claudeRoot || undefined,providerScope) : empty
    const byTime = (a,b) => String(a.time).localeCompare(String(b.time))
    const native = [...codex.events, ...claude.events].filter(visible).sort(byTime)
    // Session markers survive the cap so every conversation stays selectable.
    const recent = new Set(native.slice(-2000))
    const available = new Set(native.filter(event => event.marker).map(event => event.session + '/' + event.sessionId))
    const launches = linkLaunches(crew, claude.launches ?? new Map(),available)
    const linkable = etendo ? new Set(codex.events.filter(event => event.marker && event.provider === 'Codex' && visible(event)).map(event => event.session + '/' + event.sessionId)) : available
    const linked = project ? linkListeners(launches,project.bindings,linkable) : launches
    const selectedNative = native.filter(e => e.marker || recent.has(e))
    const selectedEvents = new Set(selectedNative)
    const observedCodex = new Map(), observedClaude = new Map()
    for (const event of codex.events) {
      const {sessionId:id, session} = event
      if (selectedEvents.has(event) && event.provider === 'Codex' && !factoryBindings.has(id) && historicalCodex.get(id) !== session)
        observedCodex.set(id,session)
    }
    // A recognized Etendo ticket worktree owns the transcript even if it also has a registry entry.
    const worktreeClaude = new Set(claude.events.filter(event => etendo && event.marker && ticketPattern.test(event.session) &&
      typeof event.cwd === 'string' && within(resolve(worktrees,event.session),event.cwd)).map(event => event.sessionId))
    const registeredClaude = readsClaude && claude.events.some(event => event.sessionId === event.session) ?
      inspectionRegistryOwners(await readRegistry(state)) : null
    for (const event of claude.events) {
      const {sessionId:id, session} = event
      if (selectedEvents.has(event) && !worktreeClaude.has(id) && providerScope.owned?.get(id)?.session === session &&
          (id !== session || registeredClaude?.get(id) === session)) observedClaude.set(id,session)
    }
    const events = [...linked, ...selectedNative].sort(byTime)
    const instructions = {...codex.instructions, ...claude.instructions}
    const progressEvents = project && !etendo ? [...linked, ...native.filter(event => event.marker)] : linked
    const taskData = await groupedTaskView(state, events.map(event => event.session)
      .concat(etendo ? (runs ?? []).map(run => run.task) : []))
    return {events, archived, allCrew, codex, claude, visible, native, instructions, progressEvents, runs, taskData, queue, hidden, localEvents:linked,
      inspection:{observedCodex, observedClaude, nativeLinks:inspectionEventLinks(selectedNative)}}
  }
  const boardMetadata = () => import('./board-operations.mjs').then(({readBoardMetadata}) =>
    readBoardMetadata({workspace,state})).catch(fallback('board metadata', {enabled:false}))
  let cachedBoardLinks
  async function inspectionTargets(feed, board) {
    if (!board.revision) cachedBoardLinks = undefined
    else if (board.revision !== cachedBoardLinks?.revision) {
      const {readBoardReport} = await import('./board-operations.mjs')
      const report = await readBoardReport({workspace,state}).catch(fallback('board report', null))
      cachedBoardLinks = report?.revision ? {revision:report.revision, items:report.items} : undefined
    }
    return taskInspectionInputs({events:feed.events, nativeLinks:feed.nativeLinks, taskKeys:feed.taskData.taskKeys, queue:feed.queue,
      flows:feed.runs, hidden:feed.hidden, boardItems:cachedBoardLinks?.items ?? []})
  }
  let publishedInspection
  const inspectionChanged = message => Object.assign(Error(message), {status:409})
  async function currentInspectionTargets(task, coldInspection) {
    const {nativeLinks = new Map(), observedCodex, observedClaude} = publishedInspection ?? coldInspection ?? {}
    const [{crew:events, hidden}, [runs, queue], board, changedCodex, changedClaude] = await Promise.all([
      readCrewFeed({linkRuns:false}), flowAndQueue(), boardMetadata(),
      observedCodex?.size ? projectBindings(state).then(bindings => inspectionBindingChanges(observedCodex,codexOwners(bindings))) : [],
      observedClaude?.size ? readRegistry(state).then(registry => inspectionBindingChanges(observedClaude,inspectionRegistryOwners(registry))) : [],
    ])
    const changes = [...changedCodex, ...changedClaude]
    const taskData = await groupedTaskView(state, [...events.map(event => event.session), ...nativeLinks.keys(), ...changes.flat().filter(Boolean)]
      .concat(etendo ? (runs ?? []).map(run => run.task) : []))
    const targets = await inspectionTargets({events, nativeLinks, taskData, queue, runs, hidden},board)
    const visibleTask = name => name && !hidden.has(name) && Object.hasOwn(taskData.taskKeys,name) ? taskData.taskKeys[name] : undefined
    if (Object.hasOwn(targets,task) && changes.some(([before, after]) => {
      const previousTask = visibleTask(before), currentTask = visibleTask(after)
      return previousTask !== currentTask && (previousTask === task || currentTask === task)
    })) throw inspectionChanged('Cambió el vínculo de las conversaciones. Actualiza la página y vuelve a consultar.')
    return targets
  }
  async function planAvailability() {
    const [generic, legacy] = await Promise.all([
      lstat(resolve(state,'repositories.json')).catch(fallback('repository plan', null)),
      etendo ? lstat(resolve(state,'tools','pr-batch.repos.json')).catch(fallback('repository plan', null)) : null,
    ])
    return {generic:Boolean(generic), etendo:Boolean(generic || legacy)}
  }
  const inspections = new Set()
  async function inspectTask(req, send, host, kind) {
    const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
    const {task, status, error} = taskInspectionRequest(req,host,kind)
    req.resume()
    if (!task) return json(status, {error})
    if (inspections.has(kind)) return json(429, {error:'Ya hay una consulta en curso en este proyecto.'})
    inspections.add(kind)
    try {
      // A direct request before the first feed preserves native PR discovery. An open page never waits for its next poll.
      let coldInspection
      if (!publishedInspection && (readsCodex || readsClaude)) {
        if (pendingEvents) await pendingEvents
        else coldInspection = (await readProjectFeed()).inspection
      }
      const targets = await currentInspectionTargets(task,coldInspection)
      if (!Object.hasOwn(targets, task)) return json(404, {error:'Tarea desconocida en este proyecto.'})
      const urls = targets[task]
      let result
      if (kind === 'delivery') {
        result = {task, pulls:[], checkedAt:new Date().toISOString(), links:urls}
        if (urls.length) {
          const inspectDelivery = inspectionServices?.inspectDelivery ?? (await import('./delivery.mjs')).inspectDelivery
          result = {...await inspectDelivery({workspace,state,task,urls,etendo}), links:urls}
        }
      } else {
        const {inspectTaskDiff, previewRepositoryPlan} = await import('./repository-plan.mjs')
        const options = {workspace,state,task,etendo,adapters:await launchAdapters()}
        result = kind === 'diff' ? await inspectTaskDiff(options)
          : {...await previewRepositoryPlan(options), checkedAt:new Date().toISOString()}
      }
      const latest = await currentInspectionTargets(task,coldInspection)
      if (!Object.hasOwn(latest, task) || JSON.stringify(latest[task]) !== JSON.stringify(urls))
        throw inspectionChanged('La tarea o sus PR vinculados cambiaron durante la consulta. Vuelve a consultar.')
      return json(200, result)
    } catch (error) {
      if (error.status === 400 || error.status === 409) return json(error.status, {error:error.message})
      return json(503, {error:kind === 'delivery' ? 'No se pudo consultar la entrega.' : kind === 'diff'
        ? 'No se pudieron consultar los cambios.' : 'No se pudo consultar el plan de repositorios.'})
    } finally { inspections.delete(kind) }
  }
  let pendingFeed, pendingEvents
  function readProjectFeed() {
    return pendingFeed ??= projectFeed().finally(() => { pendingFeed = undefined })
  }
  // Concurrent polls share one build. Each request still compares its own ETag.
  function readEvents() {
    return pendingEvents ??= buildEvents().finally(() => { pendingEvents = undefined })
  }
  const encodedFeed = body => ({body, etag:'"' + createHash('sha256').update(body).digest('base64url') + '"'})
  async function buildEvents() {
    if (observation) return encodedFeed(JSON.stringify({...observation.read(),crewBuild}))
    const feed = await readProjectFeed()
    const {events, archived, allCrew, codex, claude, visible, native, instructions, progressEvents, runs, taskData, queue} = feed
    recentMarkers = native.filter(event => event.marker && event.sessionId)
    agentSummaries?.observe(native,instructions)
    await flowApi.enrichFlowHistory(state, taskData.taskHistory, runs, claude.events.filter(visible))
    const [boardMonitor, scheduled, catalog, repoPlans, chainTasks] = await Promise.all([
      boardMetadata(),
      schedulePreview(state).catch(fallback('schedule preview', [])),
      flowCatalog(state,workspace).catch(fallback('flow catalog', {flowTemplates:null,flowAfter:{},flowVersions:{},completionRoles:[]})),
      planAvailability(),
      deliveryQueue(state).catch(fallback('delivery queue', [])),
    ])
    // A dependency has no due time or dispatchable scheduler job. Only expose the
    // waiting tasks here, never reserve a flow or let the scheduler claim them.
    const represented = new Set((runs ?? []).map(run => run.task))
    for (const {task,flow,after,blocked} of chainTasks) {
      if (represented.has(task)) continue
      represented.add(task)
      scheduled.push({kind:'flow-chain',status:'queued',session:task,flow,after,blocked})
    }
    const flowData = {schedulerControl:schedulerControl?.(), ...catalog, flows:runs, flowNames:Object.keys(catalog.flowTemplates ?? {})}
    const taskInspection = await inspectionTargets({...feed, events:feed.localEvents, nativeLinks:feed.inspection.nativeLinks},boardMonitor)
    // Counts only: the proposals themselves are loaded by the page on demand.
    const humanQueue = await humanActionQueue()
    const newTasks = await design.openTasks().catch(fallback('open tasks', undefined))
    const body = JSON.stringify({...flowData, ...taskData, runnerVersion:await runnerVersion(), crewBuild,
      boardMonitor, schedulePreview:scheduled, taskInspection, repoPlans, ...(humanQueue ? {humanActions:summarizeHumanActions(humanQueue)} : {}), ...(newTasks ? {newTasks} : {}), ...(designOff ? {designOff} : {}),
      events:events.map(({executionId,live,lastActivity,...event}) => event),
      progress:progress(progressEvents,{etendo}), queue, queueControl:etendo ? await reviewQueueControl(state) : null, ...(operator ? {operatorReady:await readyLaunchTickets(workspace)} : {}), ...(etendo ? {...await placementReport(), taskLocks:await lockReport()} : {}), usage:{...codex.usage, ...claude.usage}, instructions, ...(agentSummaries ? {threadSummaries:agentSummaries.snapshot()} : {}),
      limits:codex.limits ?? [], optimization:etendo ? await optimizationReports(log) : await projectOptimization(state,allCrew), archived, changes:await scanChanges(),
      files:await crewFiles(workspace, Object.values(instructions).map(item => item.role))})
    publishedInspection = feed.inspection
    return encodedFeed(body)
  }
  // Startup: proven stale locks of a previous run get an audit line and a stale record; healthy and detached-alive tasks are untouched.
  if (etendo) reconcileLocks(state).catch(fallback('lock reconciliation'))
  const handler = async (req, res, host) => {
    const headers = {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Crew-UI': identity,
      ...(devVersion && req.url === '/events' ? {'X-Crew-Dev':devVersion} : {}),
      'Content-Security-Policy': contentSecurityPolicy,
    }
    const send = (status, type, body) => {
      res.writeHead(status, { ...headers, 'Content-Type': type })
      res.end(body)
    }
    if (req.headers.host !== host) {
      return send(403, 'text/plain', 'Forbidden')
    }
    // A local observer supplies its own feed. Never consult project data or accept actions on its behalf.
    if (observation) {
      const site = req.headers['sec-fetch-site']
      if (req.method !== 'GET' || (site && !['same-origin','none'].includes(site)) ||
          (req.headers.origin && req.headers.origin !== originFor(req,host))) return forbidden(req,res)
      if (req.url === '/report.html' && observation.report) return send(200,'text/html; charset=utf-8',observation.report)
      if (!['/','/events'].includes(req.url)) return send(404,'text/plain','Not found')
    }
    const inspection = /^\/task-inspection\/(delivery|repositories|diff)(?:\?|$)/.exec(req.url ?? '')
    if (inspection) return inspectTask(req,send,host,inspection[1])
    const taskAction = /^\/review-queue\/(pause-task|continue-task|archive-task)\/(ETP-[0-9]+)$/.exec(req.url ?? '');
    if (etendo && (taskAction || ['/review-queue/pause','/review-queue/continue'].includes(req.url))) {
      if (req.method !== 'POST' || req.headers.origin !== originFor(req,host) ||
          req.headers['x-crew-request'] !== 'review-queue' ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        return send(403, 'text/plain', 'Forbidden');
      }
      if (!await reviewQueueControl(state)) return send(404, 'text/plain', 'Queue controls unavailable');
      try {
        req.resume();
        await runFile('python3', [resolve(state,'tools','review-queue.py'), ...(taskAction ? [taskAction[1], taskAction[2]] : [req.url.split('/').at(-1)])],
          {cwd:workspace,env:await withoutIssueToken(state,process.env),timeout:10000,maxBuffer:4096});
        return send(200, 'application/json', JSON.stringify(await reviewQueueControl(state)));
      } catch { return send(500, 'text/plain', 'Queue update failed'); }
    }
    if (!etendo && (req.url === '/questions' || req.url?.startsWith('/questions?'))) {
      const origin = originFor(req,host)
      const site = req.headers['sec-fetch-site']
      const post = req.method === 'POST'
      const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
      if (req.headersDistinct.host?.length !== 1 ||
          (site && site !== 'same-origin' && (post || site !== 'none')) ||
          (req.headers.origin !== undefined && req.headers.origin !== origin) ||
          (post && (req.headers.origin !== origin || req.headers['x-crew-request'] !== 'supervisor'))) {
        return json(403, {error:'Forbidden'})
      }
      if (!post && req.method !== 'GET') return json(405, {error:'Method not allowed'})
      try {
        const query = new URLSearchParams(req.url.slice('/questions?'.length))
        if (post ? req.url !== '/questions' : query.size !== 1 || !query.has('ticket')) {
          return json(400, {error:'Invalid question request'})
        }
        const question = post ? await readQuestion(req) : null
        const ticket = question?.ticket ?? query.get('ticket')
        if (!questionTicket.test(ticket)) return json(400, {error:'Invalid ticket'})
        const known = lines => lines.some(line => row.exec(line)?.[2] === ticket)
        if (!known(await recentLines(log, {privateFile:true}))) {
          const sessions = resolve(state, 'sessions')
          const folder = await lstat(sessions).catch(fallback('ticket log folder', null))
          if (!folder?.isDirectory() || (folder.mode & 0o022) ||
              !known(await recentLines(resolve(sessions, ticket + '.log'), {privateFile:true}))) {
            return json(404, {error:'Unknown ticket'})
          }
        }
        return json(200, {questions:question ? enqueueQuestion(state, question) : listQuestions(state, ticket)})
      } catch (error) {
        if (error instanceof InboxRequestError) {
          req.resume()
          return json(error.status, {error:error.message})
        }
        return json(503, {error:'Supervisor inbox unavailable'})
      }
    }
    // Explicit Etendo ticket actions (create the worktree, relocate a mislocated session). Same-origin, local, POST only;
    // the ticket and session come from validated query parameters and the actions are the same functions the MCP calls.
    if (etendo && req.method === 'POST' && /^\/ticket-actions\/(?:worktree|relocate|clear-stale)(?:\?|$)/.test(req.url ?? '')) {
      const origin = originFor(req,host)
      const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
      const site = req.headers['sec-fetch-site']
      if (!localPeer(req) ||
          req.headersDistinct.host?.length !== 1 || (site && site !== 'same-origin') ||
          req.headers.origin !== origin || req.headers['x-crew-request'] !== 'ticket-action') {
        req.resume(); return json(403, {error:'Forbidden'})
      }
      req.resume()
      const url = new URL(req.url, origin)
      const relocate = url.pathname.endsWith('/relocate')
      const clear = url.pathname.endsWith('/clear-stale')
      const allowed = relocate ? ['ticket', 'session', 'apply', 'agent', 'model', 'start_without_changes'] : ['ticket', 'dry_run']
      const ticket = url.searchParams.get('ticket') ?? ''
      if ([...url.searchParams.keys()].some(key => !allowed.includes(key)) || !ticketPattern.test(ticket)) return json(400, {error:'Invalid request'})
      const flag = name => url.searchParams.get(name) === '1'
      try {
        if (clear) { locksCache.at = 0; return json(200, await clearStaleTask(state, {ticket, dryRun:flag('dry_run'), by:'ui'})) }
        if (!relocate) return json(200, await createTicketWorktree({workspace, state, ticket, dryRun:flag('dry_run')}))
        const sessionId = url.searchParams.get('session') ?? ''
        if (!uuidPattern.test(sessionId)) return json(400, {error:'Invalid request'})
        const chatIds = await chatSessions(state, workspace, ticket)
        const feedIds = (await uiThreads(state, ticket, await readUiState(state, project), chatIds)).map(item => item.sessionId)
        return json(200, await relocateSession({workspace, state, project, ticket, sessionId, apply:flag('apply'), agent:url.searchParams.get('agent') ?? undefined,
          model:url.searchParams.get('model') ?? undefined, startWithoutChanges:flag('start_without_changes'), env:process.env, chatIds, feedIds}))
      } catch (error) { return json(error.status ?? 500, {error:error.code ? error.message : 'Ticket action failed', code:error.code, ...(error.recovery ? {recovery:error.recovery} : {})}) }
    }
    if (operator && req.method === 'POST' && /^\/operator-(?:chat|job|ui\/(?:state|actions))(?:\?|$)/.test(req.url ?? '')) {
      const origin = originFor(req,host)
      const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
      const site = req.headers['sec-fetch-site']
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim()
      const jobRoute = /^\/operator-job(?:\?|$)/.test(req.url)
      if (!localPeer(req) ||
          req.headersDistinct.host?.length !== 1 || (site && site !== 'same-origin') ||
          req.headers.origin !== origin || req.headers['x-crew-request'] !== 'operator' ||
          req.headersDistinct['content-type']?.length !== 1 || type !== (jobRoute ? 'application/json' : 'text/plain')) {
        req.resume(); return json(403, {error:'Forbidden'})
      }
      const url = new URL(req.url, origin)
      if (jobRoute && req.url !== '/operator-job') { req.resume(); return json(400, {error:'Invalid request'}) }
      const chat = url.pathname === '/operator-chat'
      // The ticket is optional context (the page's selection), never a requirement: the operator belongs to the project.
      const ticket = url.searchParams.get('ticket') ?? '', session = url.searchParams.get('session') || undefined
      if ([...url.searchParams.keys()].some(key => !(chat ? ['ticket', 'session'] : ['ticket']).includes(key)) ||
          (ticket && !identityPattern.test(ticket)) || (session && !uuidPattern.test(session))) { req.resume(); return json(400, {error:'Invalid request'}) }
      // JSON escapes can occupy six bytes each. Check decoded text separately.
      const limit = jobRoute ? maxText * 6 + 640 : chat ? maxText : url.pathname.endsWith('/state') ? 16384 : 16
      const chunks = []; let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size <= limit) chunks.push(chunk)
        else if (size > 1024 * 1024) { req.destroy(); return }
      }
      if (size > limit) return json(413, {error:'Message too long'})
      const body = Buffer.concat(chunks).toString('utf8')
      try {
        const env = uiEnv(req.socket.localPort,projectStatusUrl(origin,projectMount + '/'))
        if (jobRoute) {
          let request
          try { request = JSON.parse(body) } catch { return json(400, {error:'Invalid JSON'}) }
          if (!request || typeof request !== 'object' || Array.isArray(request))
            return json(400, {error:'Invalid operator job'})
          const {text,parentId,id,action,scope,task,actionId} = request
          const uuid = value => typeof value === 'string' && uuidPattern.test(value)
          const keys = Object.keys(request)
          if (keys.sort().join() === 'actionId,scope,text' && scope === 'thread' && uuid(actionId) &&
              typeof text === 'string' && text.trim()) {
            if (Buffer.byteLength(text) > maxText) return json(413,{error:'Message too long'})
            return json(200,{job:await submitJob({workspace,state,env,etendo,scope:'thread',actionId,text})})
          }
          const rootJob = parentId === undefined && (scope === 'thread' || (task === undefined && (scope === undefined || scope === 'global')))
          const followUp = uuid(parentId) && scope === undefined && task === undefined
          if (keys.every(key => ['text','parentId','scope','task'].includes(key)) && typeof text === 'string' &&
              text.trim() && (rootJob || followUp)) {
            if (Buffer.byteLength(text) > maxText) return json(413, {error:'Message too long'})
            const key = task === undefined ? undefined : await operatorTask(state,task,recentMarkers)
            return json(200, {job:await submitJob({workspace,state,text,etendo,parentId,scope,task:key,env})})
          }
          if (keys.length === 2 && uuid(id) && ['cancel','prioritize'].includes(action)) {
            return json(200, {job:await controlJob({workspace,state,id,action,etendo,env})})
          }
          return json(400, {error:'Invalid operator job'})
        }
        if (chat) {
          // A browser gives up on a response with no headers after about 5 minutes, while the turn keeps running. A long turn
          // answers 200 early and pads with spaces; a failure then travels in the body as `error`.
          const beat = setInterval(() => {
            if (!res.headersSent) res.writeHead(200, {...headers, 'Content-Type':'application/json; charset=utf-8'})
            res.write(' ')
          }, operatorHeartbeatMs)
          // The turn keeps running after its page or server is gone; its padding must not.
          res.once('close', () => clearInterval(beat))
          let status = 200, answer
          try { answer = await runOperatorChat({workspace, state, ticket, text:body, sessionId:session, etendo,env}) }
          catch (error) { status = error.status ?? 500; answer = {error:error.status ? error.message : 'Operator request failed'} }
          finally { clearInterval(beat) }
          return res.headersSent ? res.end(JSON.stringify(answer)) : json(status, answer)
        }
        if (url.pathname.endsWith('/state')) {
          let parsed
          try { parsed = JSON.parse(body) } catch { return json(400, {error:'Invalid state'}) }
          await writeUiState(state, project, {...sanitizeUiState(parsed, ticket), schedulerRunning:schedulerRunning()})
          return json(200, {chat:await chatSessions(state, workspace, ticket)})
        }
        return json(200, {actions:await consumeUiActions(state, project)})
      } catch (error) { return json(error.status ?? 500, {error:error.status ? error.message : 'Operator request failed'}) }
    }
    // The project thread for a (re)loaded or new page: read only, never starts Claude. Same guards as the POST routes, no body, no query.
    const updates = /^\/operator-updates(?:\?|$)/.test(req.url)
    if (operator && req.method === 'GET' && (req.url === '/operator-chat' || req.url === '/operator-runtime' || updates)) {
      const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
      const site = req.headers['sec-fetch-site']
      if (req.headers['x-crew-request'] !== 'operator') return send(404, 'text/plain', 'Not found')
      if (!localPeer(req) ||
          req.headersDistinct.host?.length !== 1 || (site && site !== 'same-origin') || (req.headers.origin && req.headers.origin !== originFor(req,host))) return json(403, {error:'Forbidden'})
      try {
        if (req.url === '/operator-runtime')
          return json(200,{project,schedulerRunning:schedulerRunning(),runnerVersion:await runnerVersion()})
        if (updates) {
          const args = new URL(req.url,'http://'+host).searchParams
          if ([...args.keys()].some(key=>key!=='cursor') || args.getAll('cursor').length>1)
            return json(400,{error:'Invalid request'})
          const client = new AbortController()
          const disconnect = () => client.abort()
          res.once('close',disconnect)
          try {
            const signal = drainSignal ? AbortSignal.any([client.signal,drainSignal]) : client.signal
            const delta = await poll(args.get('cursor'),signal)
            if (res.destroyed) return
            return delta ? json(200,delta) : send(204,'application/json','')
          } finally { res.off('close',disconnect) }
        }
        const [thread,jobs] = await Promise.all([operatorThread({state,workspace}),operatorJobs({workspace,state})])
        return json(200, {...thread,jobs})
      } catch { return json(500, {error:'Operator request failed'}) }
    }
    // "Iniciar" and "Archivar" of the page. Local, same origin and this project only; launching also needs the operator's mode.
    const approval = req.url === '/flow-approval'
    const boardDecision = req.url === '/board-decision'
    const boardRefresh = req.url === '/board-refresh'
    const factoryDecision = req.url === '/flow-factory'
    const flowHalt = req.url === '/flow-stop' || req.url === '/flow-relaunch'
    const humanDecision = approval || boardDecision || factoryDecision || flowHalt
    if (humanDecision || boardRefresh || req.url === '/scheduler-control' || req.url === '/flow-retry' || req.url === '/flow-discard' || req.url === '/task-status' || req.url === '/project-sessions' || req.url === '/project-sessions/start' || req.url === '/session-archive/archive' || req.url === '/session-archive/restore' ||
        req.url === '/session-archive/archive-uuid' || req.url === '/session-archive/restore-uuid') {
      const json = (status, body) => send(status, 'application/json; charset=utf-8', JSON.stringify(body))
      const origin = originFor(req,host)
      const person = identityOf(req)
      const site = req.headers['sec-fetch-site']
      const post = req.url !== '/project-sessions'
      // Separate human decisions from the operator and all agent routes.
      // This is a browser-origin boundary, not authentication against a local shell.
      if (humanDecision && (req.method !== 'POST' || req.headersDistinct.origin?.length !== 1 ||
          req.headersDistinct['content-type']?.length !== 1 || req.headersDistinct['x-crew-request']?.length !== 1 ||
          Object.keys(req.headers).some(key => key !== 'x-crew-request' && /^(?:x-|mcp-|authorization$|forwarded$)/.test(key) &&
            // The login proxy of hosted mode adds these three.
            !(person && /^x-forwarded-(?:for|host|proto)$/.test(key))) ||
          /(?:mcp|codex|claude|crew-agent|openai)/i.test(req.headers['user-agent'] ?? ''))) {
        req.resume(); return json(403, {error:'Forbidden'})
      }
      if (!localPeer(req) ||
          req.headersDistinct.host?.length !== 1 || (site && site !== 'same-origin') ||
          (req.headers.origin !== undefined && req.headers.origin !== origin) || req.headers['x-crew-request'] !== (humanDecision ? 'approval' : 'project-session') ||
          (post && (req.headers.origin !== origin || String(req.headers['content-type'] ?? '').split(';')[0].trim() !== 'application/json'))) {
        req.resume(); return json(403, {error:'Forbidden'})
      }
      const launching = req.url.startsWith('/project-sessions')
      if (launching && !operator) { req.resume(); return json(404, {error:'El inicio de sesiones no está disponible en este modo.'}) }
      if (req.method !== (post ? 'POST' : 'GET')) { req.resume(); return json(405, {error:'Method not allowed'}) }
      // In hosted mode a decision also needs the browser session of the same person.
      if (humanDecision && person && !authenticateHumanBrowser({workspace,state,origin,req})) {
        req.resume()
        return json(403, {error:person.approvals ? 'Recarga la página del proyecto para decidir desde Crew.' : approvalsOff})
      }
      try {
        if (!post) return json(200, {roles:await developmentRoles(workspace)})
        const chunks = []; let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size <= 32768) chunks.push(chunk)
          else if (size > 1024 * 1024) { req.destroy(); return }
        }
        if (size > 32768) return json(413, {error:'El pedido es demasiado largo.'})
        let body
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return json(400, {error:'Pedido inválido.'}) }
        if (boardRefresh || boardDecision) {
          if (!body || typeof body !== 'object' || Array.isArray(body))
            return json(400, {error:'Pedido inválido.'})
          if (boardRefresh ? Object.keys(body).length !== 0 :
              Object.keys(body).some(key => !['revision','ids','decision'].includes(key)))
            return json(400, {error:'Pedido inválido.'})
          const {revision,ids,decision} = body
          if (boardDecision && (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) ||
              !Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(validBoardItem) ||
              new Set(ids).size !== ids.length || !['approve','reject'].includes(decision)))
            return json(400, {error:'La revisión, los ítems o la decisión son inválidos.'})
          try {
            const {decideBoardItems, refreshBoardReport} = await import('./board-operations.mjs')
            return json(200, boardDecision
              ? await decideBoardItems({workspace,state,revision,ids,decision,human:true,person:person?.user})
              : await refreshBoardReport({workspace,state}))
          } catch (error) {
            const status = error.statusCode ?? error.status
            if (status === 409) return json(409, {error:'Revisa el informe vigente antes de volver a decidir.',
              ...(error.report ? {report:error.report} : {})})
            if (status === 404) return json(404, {error:'El seguimiento del board no está disponible.'})
            if (status === 400) return json(400, {error:'Revisa la configuración y los datos del board.'})
            return json(503, {error:'No se pudo completar la operación del board.'})
          }
        }
        if (req.url === '/scheduler-control') {
          if (!schedulerControl?.().available) return json(403, {error:'Scheduler no disponible en este modo.'})
          if (!body || typeof body.enabled !== 'boolean' || Object.keys(body).length !== 1)
            return json(400, {error:'Indica si el scheduler debe estar activo.'})
          return json(200, schedulerControl(body.enabled))
        }
        if (approval) {
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).some(key => !['task','requestId','attemptId','decision','comment'].includes(key)))
            return json(403, {error:'Forbidden'})
          const {task,requestId,attemptId,decision,comment = ''} = body
          if (typeof task !== 'string' || !identityPattern.test(task) ||
              typeof requestId !== 'string' || !uuidPattern.test(requestId) ||
              typeof attemptId !== 'string' || !uuidPattern.test(attemptId) ||
              !['authorize','reject'].includes(decision) || typeof comment !== 'string' || comment.length > 500)
            return json(400,{error:'Solicitud, intento, comentario o decisión inválidos.'})
          try {
            const result = await flowApi.decideApproval({state,task,requestId,attemptId,decision,comment:comment.trim(),person:person?.user})
            return json(200,{task,status:result.status})
          } catch {
            return json(409,{error:'No se pudo registrar la decisión. Revisa si cambió la solicitud, la etapa, la política o el commit.'})
          }
        }
        if (factoryDecision) {
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).some(key => !['task','attemptId','id','digest','decision','comment'].includes(key)))
            return json(403, {error:'Forbidden'})
          const {task,attemptId,id,digest,decision,comment = ''} = body
          if (typeof task !== 'string' || !identityPattern.test(task) || typeof attemptId !== 'string' || !uuidPattern.test(attemptId) ||
              typeof id !== 'string' || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
              !['approve','accept','reject','pause','resume'].includes(decision) || typeof comment !== 'string' || comment.length > 500)
            return json(400, {error:'Pedido, intento, comentario o decisión inválidos.'})
          try { return json(200, await flowApi.decideFactory({state,task,attemptId,id,digest,decision,comment,person:person?.user})) }
          catch { return json(409, {error:'No se pudo registrar la decisión. Revisa si cambió el plan o la etapa.'}) }
        }
        // A person stops an unfinished flow, or relaunches a stopped one with their instructions.
        if (flowHalt) {
          const relaunch = req.url === '/flow-relaunch'
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).some(key => !['task','runId',...(relaunch ? ['from','instruction'] : [])].includes(key)) ||
              typeof body.task !== 'string' || !identityPattern.test(body.task) ||
              typeof body.runId !== 'string' || !body.runId || body.runId.length > 100 ||
              (relaunch && (!Number.isSafeInteger(body.from) || typeof body.instruction !== 'string')))
            return json(400, {error:'Pedido inválido.'})
          const {task,runId,from,instruction} = body
          try {
            const {status,reason} = await (relaunch ?
              flowApi.relaunchFlow({state,task,runId,from,instruction,source:'local-ui',person:person?.user}) :
              flowApi.stopFlow({state,task,runId,source:'local-ui',person:person?.user}))
            return json(200, {task,status,...(reason ? {reason:flowReason(reason)} : {})})
          } catch (error) {
            return json(error.status ?? 409, {error:designMessage(error.message,
              'No se pudo ' + (relaunch ? 'relanzar' : 'detener') + ' el flujo. Actualiza y vuelve a intentar.')})
          }
        }
        if (req.url === '/flow-retry') {
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).some(key => !['task','attemptId'].includes(key)) ||
              typeof body.task !== 'string' || !identityPattern.test(body.task) ||
              typeof body.attemptId !== 'string' || !body.attemptId.trim())
            return json(400, {error:'Tarea o intento inválido.'})
          try { return json(200, await flowApi.retryFlow({state,task:body.task,attemptId:body.attemptId,source:'ui'})) }
          catch { return json(409, {error:'No se pudo reintentar. Revisa el intento actual y las condiciones del flujo.'}) }
        }
        // A person ends a blocked flow nobody will finish. Same gate as a retry, and no MCP tool offers it.
        if (req.url === '/flow-discard') {
          if (!body || typeof body !== 'object' || Array.isArray(body) ||
              Object.keys(body).some(key => !['task','attemptId'].includes(key)) ||
              typeof body.task !== 'string' || !identityPattern.test(body.task) ||
              // Null names a flow that stopped before its first attempt.
              !(body.attemptId === null || (typeof body.attemptId === 'string' && uuidPattern.test(body.attemptId))))
            return json(400, {error:'Tarea o intento inválido.'})
          try {
            const {status} = await flowApi.discardFlow({state,task:body.task,attemptId:body.attemptId,person:person?.user})
            return json(200, {task:body.task,status})
          } catch (error) {
            return json(error.status ?? 409, {error:designMessage(error.message,
              'No se pudo descartar el flujo. Actualiza y vuelve a intentar.')})
          }
        }
        // Bulk archive of the sessions named by a bare UUID: the body is an empty object.
        if (req.url.endsWith('-uuid')) {
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) return json(400, {error:'Pedido inválido.'})
          if (req.url === '/session-archive/restore-uuid') return json(200, {restored:(await restoreSessions(state, name => uuidPattern.test(name))).length})
          const {names, live} = await knownSessions()
          const {flowOwned,taskKeys} = await groupedTaskView(state,names)
          const result = await archiveSessions(state, [...names].filter(name => uuidPattern.test(name) && !flowOwned?.[taskKeys[name]]), {live})
          return json(200, {archived:result.archived.length, skipped:result.skipped, sessions:result.archived})
        }
        const allowed = req.url === '/task-status' ? ['session', 'status'] : launching ? ['session', 'agent', 'model', 'prompt'] : ['session']
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key)) ||
            typeof body.session !== 'string' || !identityPattern.test(body.session)) return json(400, {error:'Pedido inválido.'})
        const {session} = body
        if (req.url === '/task-status') {
          const {names} = await knownSessions()
          if (!names.has(session) && !Object.hasOwn((await groupedTaskView(state,names)).sessionGroups,session)) return json(404, {error:'Sesión desconocida en este proyecto.'})
          return json(200, await setTaskStatus(state, session, body.status))
        }
        if (launching) {
          try {
            return json(200, await launchProjectSession({adapters:await launchAdapters(), workspace, state, project, session, prompt:body.prompt, agent:body.agent, model:body.model,
              trustedSupervisor:body.agent === 'supervisor',
              resume:false, env:process.env, chatIds:await chatSessions(state, workspace, session)}))
          } catch (error) { return json(400, {error:bounded(error.message, 600)}) }
        }
        if (req.url === '/session-archive/restore') {
          return await restoreSession(state, session) ? json(200, {session, archived:false}) : json(404, {error:'La sesión no está archivada.'})
        }
        // Etendo tickets keep their own queue controls.
        if (etendo && ticketPattern.test(session)) return json(400, {error:'Los tickets de Etendo se archivan desde la cola de revisión.'})
        const {names, live} = await knownSessions()
        if (!names.has(session)) return json(404, {error:'Sesión desconocida en este proyecto.'})
        const {sessionGroups,taskKeys,flowOwned} = await groupedTaskView(state,names)
        if (Object.hasOwn(flowOwned ?? {},taskKeys[session])) return json(409, {error:'La tarea está gestionada por un flujo.'})
        if (taskKeys[session] !== session || sessionGroups[session]?.length > 1)
          return json(409, {error:'No se puede archivar solo una parte de una tarea agrupada.'})
        await archiveSession(state, session, {running:live.has(session)})
        return json(200, {session, archived:true})
      } catch (error) { return json(error.status ?? 500, {error:error.status ? error.message : 'No se pudo completar la acción.'}) }
    }
    if (['/human-actions/autopilot','/human-actions/autopilot/continue'].includes(req.url)) return autopilotRoute(req,send,host)
    if (['/human-actions','/human-actions/terminal','/human-actions/review','/human-actions/decide','/human-actions/retry'].includes(req.url) ||
        req.url.split('?',1)[0] === decisionListPath)
      return humanActionRoute(req,send,host)
    if (designPath.test(req.url)) return design.handle(req, send, host)
    if (req.method !== 'GET') return send(403, 'text/plain', 'Forbidden')
    if (req.url === '/') {
      // A hosted session also covers flow and board decisions, so its cookie spans the whole project.
      const cookie = !observation && await issueHumanBrowserSession({workspace,state,origin:originFor(req,host),req},projectMount + (identityOf(req) ? '/' : '/human-actions'))
      if (cookie) res.setHeader('Set-Cookie',cookie)
      return send(200,'text/html; charset=utf-8',page.replace('<!-- crew-projects -->',() => typeof navigation === 'function' ? navigation() :
        '<small>' + escapeHtml(observation ? observation.name : etendo ? 'Etendo AI' : basename(workspace)) + '</small>'))
    }
    const diagramLibrary = req.url === '/vendor/mermaid.min.js'
    if (!['/events','/catalog','/board-report','/costs','/project-status','/factory-configuration'].includes(req.url) && !diagramLibrary) return send(404, 'text/plain', 'Not found')
    const fetchSite = req.headers['sec-fetch-site']
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return send(403, 'text/plain', 'Forbidden')
    }
    if (diagramLibrary) {
      try { return send(200, 'text/javascript; charset=utf-8', await readFile(mermaidBundle)) }
      catch { return send(404, 'text/plain', 'Not found') }
    }
    if (['/board-report','/costs','/project-status','/factory-configuration'].includes(req.url)) {
      if (req.headersDistinct.host?.length !== 1 ||
          (req.headers.origin !== undefined && req.headers.origin !== originFor(req,host))) {
        return send(403, 'text/plain', 'Forbidden')
      }
      if (req.url === '/factory-configuration') {
        try {
          const data = await readFactoryConfiguration({workspace,state,etendo,crewBuild,operator:Boolean(operator)})
          return send(200,'application/json; charset=utf-8',JSON.stringify(data))
        } catch { return send(503,'application/json; charset=utf-8',JSON.stringify({error:'No se pudo leer la configuración de Factory.'})) }
      }
      if (req.url === '/project-status') {
        try {
          const status = await readProjectStatus({workspace,state})
          const audit = await readStewardAudit(workspace,state)
          return send(200,'application/json; charset=utf-8',JSON.stringify({...status,audit}))
        }
        catch { return send(503,'application/json; charset=utf-8',JSON.stringify({error:'No se pudo leer el estado del proyecto.'})) }
      }
      if (req.url === '/costs') {
        try { return send(200, 'application/json; charset=utf-8', await readCosts()) }
        catch { return send(503, 'application/json; charset=utf-8', JSON.stringify({error:'No se pudo calcular el costo de las tareas.'})) }
      }
      try {
        const {readBoardReport} = await import('./board-operations.mjs')
        const report = await readBoardReport({workspace,state})
        return send(200, 'application/json; charset=utf-8', JSON.stringify(report?.enabled ? report : {enabled:false}))
      } catch {
        return send(503, 'application/json; charset=utf-8', JSON.stringify({error:'No se pudo leer el informe del board.'}))
      }
    }
    try {
      if (req.url === '/catalog') {
        const catalog = await crewCatalog(workspace)
        const report = etendo
          ? await readFile(resolve(state,'optimization','roles.json'),'utf8').then(JSON.parse).catch(fallback('role report', null))
          : {roles:projectRoles(catalog,await recentEvents(log,{etendo}))}
        for (const item of catalog) {
          if (item.group === 'agents') item.lifecycle = report?.roles?.find(role => role.name === item.name)
        }
        const [templates,runs,promptConfig] = await Promise.all([
          flowApi.flowTemplates(state).catch(fallback('flow templates', {})),
          flowApi.flowViews(state).catch(fallback('flow views', [])),
          readFile(resolve(state,'factory.json'),'utf8').then(JSON.parse).catch(fallback('factory settings', null))
            .then(policy => factoryRolePrompts(state,policy?.task?.rolePrompts))
            .then(prompts => ({prompts})).catch(error => ({error:error.message} /* Shown in the catalog. */)),
        ])
        catalog.unshift(...factoryCatalogRoles(templates,runs,promptConfig.prompts,promptConfig.error))
        return send(200, 'application/json; charset=utf-8', JSON.stringify(catalog))
      }
      const {body, etag} = await readEvents()
      headers.ETag = etag
      if (req.headers['if-none-match'] === headers.ETag) return send(304, 'application/json; charset=utf-8')
      send(200, 'application/json; charset=utf-8', body)
    }
    catch { send(503, 'application/json', '{"error":"Crew log unavailable"}') }
  }
  // Short thread descriptions for the operator list: a cheap model, one call at a time, only for threads whose latest job finished.
  // Started last, so a failed creation leaves no timer, and never for a server that closed while the project loaded.
  if (operator && process.env.CREW_THREAD_SUMMARIES !== '0' && !lifetime?.aborted) {
    const summarize = createSummarizer({state,signal:lifetime})
    const tick = () => operatorJobs({workspace,state})
      .then(jobs => lifetime?.aborted ? undefined : summarize(jobs)).catch(fallback('thread summaries'))
    const first = setTimeout(tick,3000).unref()
    const every = setInterval(tick,15000).unref()
    lifetime?.addEventListener('abort', () => { clearTimeout(first); clearInterval(every) }, {once:true})
  }
  return {handler, identity, state, workspace, operator}
}

/** A server holding the external Dagu settings declares it and answers the project's other processes. */
function serveExternalDagu(workspace, state) {
  if (!externalDagu()) return
  try { declareDaguService(state) }
  catch { console.error('Crew: could not record which Dagu this project uses') }
  return serveDaguRequests({workspace,state})
}

/** Scheduled tasks start Claude, so only a Claude-mode server dispatches them. Any number of servers may share a project. */
function projectScheduler({workspace, state, etendo, operator, mode, env}) {
  if (mode !== '--claude' || process.env.CREW_SCHEDULER === '0') return null
  if (delegated(state)) {
    console.error('Crew: no scheduler for this project. It uses an external Dagu and this server has no CREW_DAGU_* settings. ' +
      'Start the server with them, or run "crew dagu --use-private" once the server that had them has stopped.')
    return null
  }
  const scheduler = startScheduler({state, dagu:projectDagu(workspace), dispatch:createDispatcher({workspace, state, etendo, operator, env})})
  if (!operator) return scheduler
  // The autopilot belongs to the server that runs the schedule: the flows it starts need it.
  const autopilot = startAutopilot({workspace, state, env, etendo})
  return {...scheduler, stop:async () => { await autopilot.stop(); await scheduler.stop() }}
}

export async function startUi(logPath, options = {}) {
  if (options.observation) {
    const {handler} = await createProjectUi(logPath,{observation:options.observation})
    const server = createServer((req,res) => handler(req,res,`127.0.0.1:${req.socket.localPort}`))
    await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve))
    return server
  }
  const {etendo, mode} = options
  externalDagu() // Partial or unsafe settings refuse to start.
  const hosted = takeHostedConfig()
  const port = hosted ? null : uiPort()
  const lifetime = new AbortController()
  const {handler, identity, state, workspace, operator} = await createProjectUi(logPath,
    {...options, designOff:Boolean(hosted && !hosted.approvals), lifetime:lifetime.signal})
  const server = createServer((req,res) => {
    if (hosted) return admit(hosted,req) ? handler(req,res,hosted.host) : forbidden(req,res)
    if (!req.socket.localPort) return res.writeHead(503).end()
    return handler(req,res,`127.0.0.1:${req.socket.localPort}`)
  })

  // A second launch reports the URL only if it matches this project and mode.
  if (!hosted) server.on('error', async error => {
    if (error.code !== 'EADDRINUSE') throw error
    lifetime.abort() // This server never listens, so it never closes.
    const url = `http://127.0.0.1:${port}/`
    try {
      const response = await fetch(url, {signal:AbortSignal.timeout(2000)})
      await response.body?.cancel()
      if (response.ok && response.headers.get('x-crew-ui') === identity) {
        console.log(`Crew en vivo ya está corriendo · ${url}`)
        return
      }
    } catch { /* The process using the port may have stopped. */ }
    console.error(`El puerto ${port} está ocupado. Detén el proceso previo o elige otro CREW_UI_PORT.`)
    process.exitCode = 1
  })

  let scheduler
  server.on('close', () => { lifetime.abort(); scheduler?.stop() })
  const started = async () => {
    const origin = hosted?.origin ?? `http://127.0.0.1:${server.address().port}`
    const env = uiEnv(server.address().port,projectStatusUrl(origin))
    if (operator) server.once('close',operatorQueue({workspace,state,etendo,env}))
    const stopDagu = serveExternalDagu(workspace, state)
    if (stopDagu) server.once('close',stopDagu)
    scheduler = projectScheduler({workspace, state, etendo, operator, mode, env})
    startReviewLinkSync(server,{workspace,state,etendo,dev:options.dev || options.devVersion})
    const url = hosted ? hosted.origin + '/' : `http://127.0.0.1:${server.address().port}/`
    if (etendo) {
      const stateFile = resolve(state,'crew-ui.json')
      try {
        const file = await open(stateFile, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
        try {
          const stat = await file.stat()
          if (!stat.isFile() || stat.nlink !== 1) throw Error('Expected a private state file')
          await file.chmod(0o600)
          await file.truncate()
          await file.writeFile(JSON.stringify({url, mode:mode ?? 'solo log de crew'}))
        } finally { await file.close() }
      } catch (error) { console.error(`No se pudo guardar ${stateFile}: ${error.message}`) }
    }
    console.log(`Crew en vivo · ${url}`)
  }
  if (hosted) {
    await listenHosted(server,hosted)
    // Nobody has the server yet, so it cannot be closed during this wait. A socket in use records nothing.
    await recordDecisions(state, hosted)
    await started()
  } else {
    // Before listening: a server closed right after it listens must not find the start half done.
    await recordDecisions(state, hosted)
    server.listen(port, '127.0.0.1', started)
  }
  return server
}

async function readProjectRegistry(file) {
  let handle
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const metadata = await handle.stat()
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.mode & 0o077 || metadata.size > 1024 * 1024) {
      throw Error('Expected a private Crew project registry')
    }
    const paths = JSON.parse(await handle.readFile('utf8'))
    if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string' || !isAbsolute(path))) {
      throw Error('Invalid Crew project registry')
    }
    return paths
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  } finally { await handle?.close() }
}

export async function startGlobalUi(stateRoot, {etendo: etendoMode = false, mode, dev = false, devProjects = new Set(), onDevScheduler, humanActionServices, inspectionServices, designServices} = {}) {
  externalDagu()
  const hosted = takeHostedConfig()
  const devVersion = dev ? randomUUID() : undefined
  const writes = new Set()
  const drain = dev ? new AbortController() : undefined
  const initial = await realpath(stateRoot)
  const etendo = etendoMode ? initial : undefined
  const registry = resolve(initial,'.crew','global-projects.json')
  const idFor = path => createHash('sha256').update(path).digest('hex').slice(0,16)
  const defaultId = idFor(initial)
  const href = id => '/projects/' + id + '/'
  // Hosted mode serves only the project it was started for: the saved registry is never read.
  const entries = new Map([initial, ...hosted ? [] : await readProjectRegistry(registry)].map(path => [idFor(path), path]))
  const active = new Map()
  let pendingSave = Promise.resolve()
  const lifetime = new AbortController()
  // One scheduler per saved project, started with the server: a restart picks up due tasks without anybody opening the page.
  const schedulers = new Map()
  const queues = new Map()
  const daguServers = new Map()
  let listening = false
  let draining = false
  let closing = false
  const stopping = new Map()
  function projectEnv(id) {
    const port = server.address().port
    return uiEnv(port,projectStatusUrl(hosted?.origin ?? `http://127.0.0.1:${port}`,href(id)))
  }
  function stopScheduler(path) {
    const scheduler = schedulers.get(path)
    if (!scheduler) return
    schedulers.delete(path)
    // stop() clears the interval synchronously. Do not restart until the current pass has settled.
    stopping.set(path, scheduler.stop().finally(() => stopping.delete(path)))
  }
  function control(path, id, enabled) {
    const available = listening && mode === '--claude' && process.env.CREW_SCHEDULER !== '0' && !stopping.has(path)
    if (enabled !== undefined && available && enabled !== schedulers.has(path)) {
      if (enabled) {
        const scheduler = projectScheduler({workspace:path, state:resolve(path,'.crew'), etendo:path === etendo, operator:true, mode, env:projectEnv(id)})
        if (scheduler) schedulers.set(path, scheduler)
      } else stopScheduler(path)
      onDevScheduler?.(id, schedulers.has(path))
    }
    return {available:available && !stopping.has(path), running:schedulers.has(path)}
  }
  async function schedule(path) {
    if (!listening || schedulers.has(path)) return
    const workspace = await projectPath(path).catch(fallback('saved project', null))
    if (!workspace) return
    await recordDecisions(resolve(workspace,'.crew'), hosted)
    // Nothing waits from this check to the scheduler's entry, so two overlapping calls start only one.
    if (!listening || schedulers.has(path)) return
    // Every mode serves the external Dagu; only a Claude-mode server dispatches and runs operator jobs.
    if (!daguServers.has(path)) {
      const stopDagu = serveExternalDagu(workspace,resolve(workspace,'.crew'))
      if (stopDagu) daguServers.set(path,stopDagu)
    }
    if (mode !== '--claude') return
    const env = projectEnv(idFor(path))
    if (!queues.has(path)) queues.set(path,operatorQueue({workspace,state:resolve(workspace,'.crew'),etendo:path === etendo,env}))
    if (dev && !devProjects.has(idFor(path))) return
    if (dev) return control(workspace,idFor(path),true)
    const scheduler = projectScheduler({workspace, state:resolve(workspace,'.crew'), etendo:path === etendo, operator:true, mode, env})
    if (scheduler) schedulers.set(path, scheduler)
  }

  function saveProject(workspace) {
    const id = idFor(workspace)
    const save = pendingSave.then(async () => {
      if (entries.has(id)) return id
      const temporary = registry + '.' + randomUUID()
      try {
        const saved = [...new Set([...await readProjectRegistry(registry), workspace])].filter(path => path !== initial)
        await writeFile(temporary, JSON.stringify(saved, null, 2) + '\n', {flag:'wx', mode:0o600})
        await rename(temporary, registry)
        for (const path of saved) entries.set(idFor(path), path)
        for (const path of saved) await schedule(path)
      } finally { await rm(temporary,{force:true}) }
      return id
    })
    pendingSave = save.catch(() => { /* The caller gets the failure; this only keeps the chain alive. */ })
    return save
  }

  async function projectPath(path) {
    const workspace = await realpath(path)
    if (!(await stat(resolve(workspace,'.crew'))).isDirectory()) throw Error('Expected a Crew project')
    return workspace
  }

  function navigation(current) {
    const label = path => escapeHtml(path === etendo ? 'Etendo AI' : basename(path))
    if (hosted) return '<small>' + label(entries.get(current)) + '</small>'
    return '<details class="project-picker"><summary class="project-trigger" aria-label="Cambiar proyecto"><span>' +
      label(entries.get(current)) + '</span></summary><div class="project-popover"><h2>Proyectos guardados</h2><div class="project-options">' +
      [...entries].map(([id,path]) => '<a class="project-option" href="' + href(id) + '" title="' + escapeHtml(path) + '"' +
        (id === current ? ' aria-current="page"' : '') + '><span>' + label(path) + '</span></a>').join('') +
      '</div><details class="project-add"><summary>+ Agregar proyecto</summary>' +
      '<form id="crew-add-project"><label for="crew-project-path">Ruta del proyecto</label>' +
      '<input id="crew-project-path" type="text" placeholder="/ruta/al/proyecto" required maxlength="4096">' +
      '<button class="pill line" type="submit">Agregar y abrir</button><p role="status"></p></form></details></div></details>'
  }

  const server = createServer(async (req, res) => {
    if (hosted && !admit(hosted,req)) return forbidden(req,res)
    if ((!hosted && !req.socket.localPort) || closing || (draining && req.method === 'POST')) {
      req.resume(); return res.writeHead(503,{Connection:'close'}).end()
    }
    const host = hosted ? hosted.host : `127.0.0.1:${req.socket.localPort}`
    if (req.headers.host !== host) {
      res.writeHead(403).end()
      return
    }
    if (req.url === '/' && req.method === 'GET') {
      res.writeHead(302, {Location:href(defaultId), 'Cache-Control':'no-store'}).end()
      return
    }
    if (req.url === '/projects' && req.method === 'POST') {
      const json = (status, body) => res.writeHead(status, {
        'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
      }).end(JSON.stringify(body))
      if (hosted || req.headers.origin !== 'http://' + host || req.headers['x-crew-request'] !== 'add-project') {
        req.resume()
        return json(403, {error:'Solicitud no autorizada.'})
      }
      const chunks = []
      let length = 0
      for await (const chunk of req.iterator({destroyOnReturn:false})) {
        length += chunk.length
        if (length > 16384) {
          req.resume()
          return json(413, {error:'La ruta es demasiado larga.'})
        }
        chunks.push(chunk)
      }
      let workspace
      try {
        const {path} = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const expanded = path.startsWith('~/') ? resolve(homedir(),path.slice(2)) : path
        if (!isAbsolute(expanded)) return json(400, {error:'Ingresa una ruta absoluta.'})
        workspace = await projectPath(expanded)
      } catch {
        return json(400, {error:'La ruta debe apuntar a un proyecto con una carpeta .crew.'})
      }
      try { return json(200, {url:href(await saveProject(workspace))}) }
      catch { return json(500, {error:'No se pudo guardar el proyecto.'}) }
    }
    const route = /^\/projects\/([a-f0-9]{16})(\/.*)$/.exec(req.url ?? '')
    const workspace = route && entries.get(route[1])
    if (!workspace) {
      res.writeHead(404).end()
      return
    }
    const id = route[1]
    if (!active.has(id)) {
      active.set(id, projectPath(workspace).then(path => createProjectUi(resolve(path,'.crew','live.log'),
        {etendo:path === etendo, mode, devVersion, drainSignal:drain?.signal, schedulerControl:dev ? enabled => control(path,id,enabled) : undefined,
          navigation:() => navigation(id), projectMount:href(id).slice(0,-1), humanActionServices, inspectionServices, designServices,
          designOff:Boolean(hosted && !hosted.approvals), lifetime:lifetime.signal})).catch(error => {
        active.delete(id)
        throw error
      }))
    }
    let project
    try { project = await active.get(id) }
    catch {
      res.writeHead(404, {'Content-Type':'text/html; charset=utf-8', 'Cache-Control':'no-store'}).end(
        '<p>La carpeta del proyecto guardado no está disponible.</p><a href="/">Volver a Crew</a>')
      return
    }
    if (closing || (draining && req.method === 'POST')) { req.resume(); return res.writeHead(503,{Connection:'close'}).end() }
    req.url = route[2]
    const result = project.handler(req,res,host)
    if (!dev || req.method !== 'POST') return result
    // A disconnected browser can leave an operator turn running.
    writes.add(result)
    try { return await result } finally { writes.delete(result) }
  })
  if (hosted) await listenHosted(server,hosted)
  else await new Promise((ready, fail) => {
    server.once('error', fail)
    server.listen(uiPort(), '127.0.0.1', () => {
      server.off('error', fail)
      ready()
    })
  })
  if (dev) server.drain = async () => {
    draining = true
    listening = false
    for (const path of schedulers.keys()) stopScheduler(path)
    await Promise.allSettled([...stopping.values(), ...[...queues.values(), ...daguServers.values()].map(stop => stop())])
    queues.clear()
    daguServers.clear()
    if (mode === '--claude') await waitForOperatorJobs()
    while (writes.size) await Promise.allSettled(writes)
    closing = true
    drain.abort()
    await new Promise(done => server.close(done))
    await Promise.allSettled([...writes, pendingSave])
  }
  listening = true
  server.on('close', () => {
    lifetime.abort()
    for (const stop of [...queues.values(), ...daguServers.values()]) stop()
    queues.clear()
    daguServers.clear()
    listening = false
    for (const path of schedulers.keys()) stopScheduler(path)
  })
  if (etendo) startReviewLinkSync(server,{workspace:etendo,state:resolve(etendo,'.crew'),etendo:true,dev})
  for (const path of entries.values()) await schedule(path)
  console.log(`Crew · ${entries.size} proyectos guardados · ${hosted ? hosted.origin : 'http://127.0.0.1:' + server.address().port}/`)
  return server
}

const entry = process.argv[1] && await realpath(process.argv[1]).catch(() => null /* argv may not name a file when this module is imported. */)
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const [, , log, mode] = process.argv
  await startUi(log,{etendo:true,mode})
}
