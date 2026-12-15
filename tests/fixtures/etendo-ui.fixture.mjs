// Browser fixture for the Etendo worktree/placement UI (issues #31-#33). Not a test: it builds a throwaway Etendo-shaped
// workspace in a temporary directory (fake bin/crew, fake bin/worktree, fake Claude, real temporary git repositories) and
// serves the real Crew UI on it, so the page can be driven in a browser. It never touches any real checkout or process.
//   node tests/fixtures/etendo-ui.fixture.mjs        -> prints {"url", "root", "tickets"} and stays running until interrupted
import { execFileSync, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=f', '-c', 'user.email=f@f', '-c', 'commit.gpgsign=false', ...args], {cwd, stdio:'pipe'})
const root = await realpath(await mkdtemp(join(tmpdir(), 'crew-ui-fixture-')))
const workspace = join(root, 'ws')
await mkdir(join(workspace, 'bin'), {recursive:true})
await mkdir(join(workspace, 'worktrees'))
execFileSync(process.execPath, [join(repo, 'crew.mjs'), 'init'], {cwd:workspace, stdio:'pipe'})
await mkdir(join(workspace, '.crew', 'agents'), {recursive:true})
await writeFile(join(workspace, '.crew', 'agents', 'qa.md'), '---\ndescription: quality checks\n---\n# qa\n')
await writeFile(join(workspace, 'bin', 'crew'), '#!/usr/bin/env bash\necho "fixture adapter: $*"\n', {mode:0o755})
await writeFile(join(workspace, 'bin', 'worktree'), `#!/usr/bin/env bash
set -euo pipefail
ws="$(cd "$(dirname "$0")/.." && pwd -P)"; ticket="$1"
mkdir -p "$ws/worktrees/$ticket/schema-forge"; git init -q "$ws/worktrees/$ticket"; git init -q "$ws/worktrees/$ticket/schema-forge"
echo "fixture worktree created for $ticket"
`, {mode:0o755})
// ETP-1: a real worktree. Its session ran in stack/etendo_core (outside). ETP-3: a second session that ran inside.
const source = join(workspace, 'stack', 'etendo_core')
await mkdir(source, {recursive:true})
git(source, 'init', '-q', '-b', 'main'); await writeFile(join(source, 'a.txt'), 'one\n'); git(source, 'add', '.'); git(source, 'commit', '-q', '-m', 'base')
await mkdir(join(workspace, 'worktrees', 'ETP-1'))
git(join(workspace, 'worktrees', 'ETP-1'), 'init', '-q')
git(source, 'worktree', 'add', '-q', '-b', 'feature/ETP-1', join(workspace, 'worktrees', 'ETP-1', 'schema-forge'))
await writeFile(join(source, 'a.txt'), 'one\nsession change\n')
const key = workspace.replace(/[^a-zA-Z0-9]/g, '-')
const claudeRoot = join(root, 'claude-config', 'projects')
const stamp = new Date()
const iso = offset => new Date(stamp.getTime() + offset).toISOString()
const session = async (id, cwd, folder, agent) => {
  await mkdir(join(claudeRoot, folder), {recursive:true})
  await writeFile(join(claudeRoot, folder, id + '.jsonl'), [
    {type:'user', sessionId:id, cwd, timestamp:iso(2000), message:{role:'user', content:`ETP-1: ${agent} please implement the change`}},
    {type:'assistant', sessionId:id, cwd, timestamp:iso(3000), message:{id:'m' + id.slice(0, 4), model:'claude-sonnet', role:'assistant', content:[{type:'text', text:'Editing a.txt'}, {type:'tool_use', id:'t1', name:'Edit', input:{file_path:join(cwd, 'a.txt')}}]}},
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
}
const outsideId = '11111111-aaaa-4bbb-8ccc-dddddddddddd'
await session(outsideId, source, key + '-stack-etendo_core', 'qa')
await writeFile(join(workspace, '.crew', 'live.log'), `${iso(0)}  ETP-1  requested_by=qa  claude-11111111  START executor=process model=claude-sonnet execution=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\n`)
await mkdir(join(workspace, '.crew', 'operator-chat'), {recursive:true})
await writeFile(join(workspace, '.crew', 'operator-chat', 'sessions.json'), JSON.stringify({'ETP-1':{chat:[], dev:[outsideId, '22222222-aaaa-4bbb-8ccc-dddddddddddd']}}))
// ETP-1 also has a task lock whose process is gone (a legacy pid-only lock with its launch record): the UI shows "Obsoleta" and "Liberar".
const goneProcess = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {encoding:'utf8'})
await writeFile(join(workspace, '.crew', 'operator-chat', 'ETP-1.lock'), goneProcess)
await mkdir(join(workspace, '.crew', 'operator-chat', 'launches'), {recursive:true})
await writeFile(join(workspace, '.crew', 'operator-chat', 'launches', `ETP-1-${outsideId}.json`), JSON.stringify({ticket:'ETP-1', sessionId:outsideId, pid:Number(goneProcess), started:'Tue Dec 15 14:04:57 2026', cwd:source, agent:'qa', model:'opus', at:iso(0)}))
const live = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', '--session-id', outsideId], {stdio:'ignore', detached:true})
live.unref()
const env = {...process.env, CLAUDE_CONFIG_DIR:join(root, 'claude-config'), CREW_UI_PORT:String(process.env.CREW_UI_PORT ?? 0), CREW_CLAUDE_BIN:'/usr/bin/true'}
Object.assign(process.env, env)
const {startUi} = await import(join(repo, 'crew-ui', 'server.mjs'))
const server = await startUi(join(workspace, '.crew', 'live.log'), {etendo:true, mode:'--claude'})
const {readFile} = await import('node:fs/promises')
let url
for (let i = 0; i < 100 && !url; i++) { url = JSON.parse(await readFile(join(workspace, '.crew', 'crew-ui.json'), 'utf8').catch(() => 'null'))?.url; if (!url) await new Promise(done => setTimeout(done, 50)) }
console.log(JSON.stringify({url, root, workspace, tickets:{'ETP-1':'worktree ready, one session outside', 'ETP-2':'no worktree (create button)'}, outsideSession:outsideId, liveProcess:live.pid}))
const stop = async () => { try { process.kill(live.pid, 'SIGKILL') } catch {} server?.close?.(); await rm(root, {recursive:true, force:true}); process.exit(0) }
process.on('SIGINT', stop); process.on('SIGTERM', stop)
setInterval(() => {}, 1 << 30)
