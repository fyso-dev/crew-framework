import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { requireDispatch } from '../chat/policy.mjs'
import { learningPair, registration, registrationHash } from '../chat/study.mjs'

const prefix = 'Crew learning ' + registrationHash.slice(0, 12) + ' pair '
const invalid = () => { throw Error('history-unconfirmed') }

// Public metadata only. No GitHub token, API key, user-supplied URL, curlrc,
// redirects or retries. Missing, truncated or inconsistent history blocks.
function read(path) {
  const { PATH, HTTPS_PROXY, https_proxy } = process.env
  const proxy = https_proxy || HTTPS_PROXY
  const env = { PATH }
  if (proxy) {
    const url = new URL(proxy)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) invalid()
    env.HTTPS_PROXY = proxy
  }
  return JSON.parse(execFileSync('curl', ['-q', '--silent', '--fail', '--proto', '=https',
    '--max-time', '15', '--max-filesize', '4194304', '-H', 'Accept: application/vnd.github+json',
    '-H', 'X-GitHub-Api-Version: 2022-11-28', 'https://api.github.com/repos/fyso-dev/crew-framework/actions/' + path],
  { env, timeout: 17000, maxBuffer: 4194304, stdio: ['ignore', 'pipe', 'ignore'] }))
}

function consumed(run, get) {
  if (run.conclusion === 'success') return true
  const { total_count, jobs } = get('runs/' + run.id + '/attempts/1/jobs?per_page=30')
  if (total_count !== 3 || jobs.length !== total_count ||
      jobs.some(j => j.run_id !== run.id || j.head_sha !== run.head_sha ||
        j.run_attempt !== 1 || j.status !== 'completed')) invalid()
  const { preflight, provider, factory } = Object.fromEntries(jobs.map(j => [j.name, j.conclusion]))
  if (['failure', 'skipped', 'cancelled'].includes(preflight) && provider === 'skipped' && factory === 'skipped') {
    return false
  }
  // A completed provider with a rejected delivery consumes its slot too.
  if (preflight === 'success' && provider === 'success' && factory === 'failure') return true
  invalid()
}

// The workflow concurrency group serializes preflight through settlement.
// Its source receipt predates this registration. Require a contiguous ledger
// from there through this run so deleting an entry cannot free a slot.
export function verifyHistory(env, get = read) {
  requireDispatch(env)
  const pair = learningPair(env)
  if (!pair || env.GITHUB_JOB !== 'preflight' || env.LAB_MODE !== 'groq' || 'GROQ_API_KEY' in env) invalid()
  const { total_count, workflow_runs: runs } = get('workflows/groq-lab.yml/runs?event=workflow_dispatch&branch=main&per_page=100')
  if (!Array.isArray(runs) || runs.length !== total_count || total_count > 100) invalid()
  const current = runs.find(r => String(r.id) === env.GITHUB_RUN_ID)
  const anchor = runs.find(r => String(r.id) === registration().sourceRun)
  if (!anchor || anchor.conclusion !== 'success' || !current || current.head_sha !== env.GITHUB_SHA ||
      String(current.run_number) !== env.GITHUB_RUN_NUMBER || current.status !== 'in_progress' ||
      current.display_title !== prefix + pair || current.run_number <= anchor.run_number ||
      new Set(runs.map(r => r.id)).size !== total_count || new Set(runs.map(r => r.run_number)).size !== total_count) invalid()
  const ledger = runs.filter(r => r.run_number >= anchor.run_number && r.run_number <= current.run_number)
    .sort((a, b) => a.run_number - b.run_number)
  if (ledger.length !== current.run_number - anchor.run_number + 1) invalid()
  let expected = 1
  for (const run of ledger) {
    if (!Number.isSafeInteger(run.id) || !Number.isSafeInteger(run.run_number) ||
        run.workflow_id !== anchor.workflow_id || run.run_attempt !== 1 || run.head_branch !== 'main' ||
        run.event !== 'workflow_dispatch' || run.path !== '.github/workflows/groq-lab.yml' ||
        !/^[0-9a-f]{40}$/.test(run.head_sha)) invalid()
    if (run === current) break
    if (run.status !== 'completed') invalid()
    if (run.display_title === 'Crew Groq lab') continue
    if (!run.display_title.startsWith(prefix)) invalid()
    if (!consumed(run, get)) continue
    if (run.display_title !== prefix + expected) invalid()
    expected++
  }
  if (pair !== expected) invalid()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    verifyHistory(process.env)
    console.log('Orden del par e historial público comprobados antes de habilitar el proveedor.')
  } catch {
    console.error('No se pudo verificar un par nuevo en el orden registrado. Revisá el historial y los recibos antes de continuar. No se habilitó el proveedor.')
    process.exitCode = 2
  }
}
