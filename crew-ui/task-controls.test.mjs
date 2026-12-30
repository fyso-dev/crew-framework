import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import {dashboardSource} from './dashboard-source.mjs'

// Stand-in for the project-owned tools/review-queue.py; it only touches the isolated fixture database.
const helper = `import sqlite3, sys
from pathlib import Path
db = sqlite3.connect(Path(__file__).resolve().parents[1] / "sessions/review-queue.sqlite")
mode, *args = sys.argv[1:]
with db:
    if mode in ("pause", "continue"):
        db.execute("UPDATE queue_control SET paused=? WHERE id=1", (int(mode == "pause"),))
    elif mode == "archive-task":
        n = db.execute("UPDATE tasks SET status='archived' WHERE ticket=? AND status NOT IN ('running','archived')", args).rowcount
    elif mode == "pause-task":
        n = db.execute("UPDATE tasks SET stop_requested=1, status=CASE WHEN status='running' THEN status ELSE 'paused' END WHERE ticket=?", args).rowcount
    elif mode == "continue-task":
        n = db.execute("UPDATE tasks SET stop_requested=0, priority=0, status=CASE WHEN status='running' THEN status ELSE 'queued' END WHERE ticket=?", args).rowcount
    else: raise SystemExit(1)
`

test('per-task Continue/Stop/Archive endpoints validate the request and drive the review-queue helper', async () => {
  const root = await mkdtemp(join(tmpdir(), 'crew-task-controls-'))
  const state = join(root, '.crew'), saved = {...process.env}
  let server
  try {
    await mkdir(join(state, 'sessions'), {recursive:true})
    await mkdir(join(state, 'tools'))
    await writeFile(join(state, 'tools', 'review-queue.py'), helper)
    await writeFile(join(state, 'live.log'), '')
    const file = join(state, 'sessions', 'review-queue.sqlite')
    const db = new DatabaseSync(file)
    db.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY, ticket TEXT UNIQUE, goal TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 1, note TEXT NOT NULL DEFAULT '', stop_requested INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE queue_control (id INTEGER PRIMARY KEY CHECK(id=1), paused INTEGER NOT NULL); INSERT INTO queue_control VALUES(1,0);
      INSERT INTO tasks(ticket,status) VALUES('ETP-1','running'),('ETP-2','queued'),('ETP-3','waiting')`)
    db.close()
    await chmod(file, 0o600)
    process.env.CREW_UI_PORT = '0'
    const { startUi } = await import('./server.mjs')
    server = await startUi(join(state, 'live.log'), {etendo:true, mode:'--claude'})
    let origin
    for (let i = 0; i < 100 && !origin; i++) {
      origin = JSON.parse(await readFile(join(state, 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url
      if (!origin) await new Promise(done => setTimeout(done, 50))
    }
    origin = new URL(origin).origin
    const good = {Origin:origin, 'X-Crew-Request':'review-queue'}
    const post = (path, headers = good) => fetch(origin + path, {method:'POST', headers})
    const rows = () => { const d = new DatabaseSync(file, {readOnly:true}); try { return d.prepare('SELECT ticket,status,stop_requested s FROM tasks').all() } finally { d.close() } }

    for (const headers of [{...good, Origin:'http://evil.example'}, {...good, 'X-Crew-Request':'x'}, {'X-Crew-Request':'review-queue'}]) {
      assert.equal((await post('/review-queue/archive-task/ETP-2', headers)).status, 403)
    }
    assert.equal((await fetch(origin + '/review-queue/archive-task/ETP-2')).status, 403)
    assert.notEqual((await post('/review-queue/archive-task/ETP-2;x')).status, 200)
    assert.equal(rows().find(r => r.ticket === 'ETP-2').status, 'queued')

    assert.equal((await post('/review-queue/pause-task/ETP-1')).status, 200)
    assert.deepEqual({...rows().find(r => r.ticket === 'ETP-1')}, {ticket:'ETP-1', status:'running', s:1})
    assert.equal((await post('/review-queue/archive-task/ETP-1')).status, 200) // helper decides; running stays
    assert.equal(rows().find(r => r.ticket === 'ETP-1').status, 'running')
    assert.equal((await post('/review-queue/archive-task/ETP-2')).status, 200)
    assert.equal(rows().find(r => r.ticket === 'ETP-2').status, 'archived')
    assert.equal((await post('/review-queue/continue-task/ETP-3')).status, 200)

    const events = await (await fetch(origin + '/events')).json()
    assert.equal(events.queue.find(t => t.ticket === 'ETP-1').stopRequested, true)
    assert.equal(events.queue.find(t => t.ticket === 'ETP-2').status, 'archived')
    // Queue-level controls still work.
    assert.equal((await post('/review-queue/pause')).status, 200)
    assert.equal((await (await fetch(origin + '/events')).json()).queueControl.paused, true)
    const page = await (await fetch(origin + '/')).text()
    assert.match(page, /id="task-queue-controls"/)
  } finally {
    if (server) await new Promise(done => server.close(done))
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
    await rm(root, {recursive:true, force:true})
  }
})

const template = dashboardSource

/** The ids each element of the ticket header sits inside, read from the static markup. */
function headerAncestors() {
  const markup = template.slice(template.indexOf('<div class="page-head task-header">'), template.indexOf('<section id="ticket-notice"'))
  const stack = [], found = new Map()
  for (const [, closing, tag, attributes] of markup.matchAll(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/g)) {
    if (closing) { stack.pop(); continue }
    const id = /\sid="([^"]+)"/.exec(attributes)?.[1]
    if (id) found.set(id, stack.filter(Boolean))
    if (!['input', 'br', 'img'].includes(tag)) stack.push(id ?? '')
  }
  return found
}

test('secondary ticket details are inside the ticket menu and the ticket controls stay outside it', () => {
  const found = headerAncestors()
  for (const id of ['flow-lock', 'personal-note', 'archive-session', 'task-queue-archive', 'task-handoff', 'menu-dagu', 'instructions', 'usage'])
    assert.ok(found.get(id)?.includes('ticket-menu'), id + ' inside the menu')
  for (const id of ['open-start-session', 'verify-merge', 'task-queue-controls', 'task-editor', 'session-feedback', 'note-warning',
    'task-pull-requests', 'task-review-result', 'ticket-worktree']) {
    assert.ok(found.has(id), id + ' in the header')
    assert.ok(!found.get(id).includes('ticket-menu'), id + ' outside the menu')
  }
  // The ticket chat left the header for the operator panel, so the header stays on one line.
  assert.ok(!found.has('task-chat') && !found.has('operator-destination'))
  // Pull requests and the review result share one row.
  for (const id of ['task-pull-requests', 'task-review-result']) assert.ok(found.get(id).includes('task-evidence'), id)
  // Moved, not copied.
  for (const id of found.keys()) assert.equal(template.split(' id="' + id + '"').length, 2, id + ' once')
  assert.match(template, /<details id="ticket-menu" hidden>\s*<summary id="ticket-menu-button" aria-label="Más opciones del ticket"/)
})
