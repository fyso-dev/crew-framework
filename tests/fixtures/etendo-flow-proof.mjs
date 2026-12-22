import {execFileSync} from 'node:child_process'
import {mkdir,mkdtemp,realpath,rm,utimes,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {delimiter,join} from 'node:path'
import {verifyEtendoFlowProof} from '../../crew-ui/etendo-flow-proof.mjs'

export const ticket = 'ETP-1844', repo = 'test-org/example_core', branch = 'feature/' + ticket, base = 'epic/ETP-1000'
const flow = 'pr-review'
export const approvalRows = [47,58]
export const prompt = `Goal rev 2 group D, board-state rows 47, 58. PR: core#13 = ${repo}#13, branch ${branch}, base ${base} (NOT develop).`
const startedAt = '2026-12-21T19:13:03.576Z', endedAt = '2026-12-21T19:14:12.999Z'
const first = '2026-12-21T19:13:39.214Z', at = '2026-12-21T19:13:39.257Z', last = '2026-12-21T19:13:49.000Z'
const git = (cwd,...args) => execFileSync('git',args,{cwd,encoding:'utf8',env:{PATH:process.env.PATH,
  GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim()

export async function etendoProofFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(),'crew-etendo-proof-')))
  const workspace = join(root,'workspace'), state = join(workspace,'.crew')
  const worktree = join(workspace,'worktrees',ticket), pushArea = join(worktree,'.crew-ticket','ship')
  const bin = join(root,'bin'), trace = join(root,'trace'), answer = join(root,'answer')
  const tools = join(state,'tools'), allowlist = join(tools,'pr-batch.repos.json')
  const goalFile = join(state,'goal.md'), boardFile = join(state,'board-state.md')
  const boardAfterQuery = join(root,'board-after-query')
  const board = [
    '| # | Item | Category | Approved action | Evidence | Owner | State |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '| 47 | Group D ('+ticket+') | PIPELINE | Create worktree and launch `'+flow+'` per ticket. No force. | Owner decision | operator | approved |',
    '| 58 | Tests before CI | PIPELINE | Check reviewed commit before launching. | Goal rev 2 | operator | approved |',
  ].join('\n') + '\n'
  await Promise.all([bin,tools,pushArea].map(path => mkdir(path,{recursive:true,mode:0o700})))
  const goal = '# Project Goal\n\n- **Revision:** 2\n- **Approved by:** owner (fixture), operator chat, 2026-12-21.\n'
  await writeFile(goalFile,goal)
  await writeFile(boardFile,board)
  await writeFile(allowlist,JSON.stringify({core:{repo,expectedBase:base}}),{mode:0o600})
  git(worktree,'init','-q','-b',branch)
  git(worktree,'remote','add','origin','git@github.com:' + repo + '.git')
  git(worktree,'-c','user.name=fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','fixture')
  const commit = git(worktree,'rev-parse','HEAD')
  const makeAnswer = () => ({data:{repository:{nameWithOwner:repo,pullRequest:{number:13,state:'OPEN',isDraft:false,
    headRefName:branch,headRefOid:commit,headRepository:{nameWithOwner:repo},baseRefName:base,mergeable:'MERGEABLE',
    statusCheckRollup:{commit:{oid:commit},state:'SUCCESS',contexts:{totalCount:2,pageInfo:{hasNextPage:false},
      nodes:[{__typename:'CheckRun',status:'COMPLETED',conclusion:'SUCCESS'},{__typename:'StatusContext',state:'SUCCESS'}]}}}}}})
  await writeFile(join(bin,'gh'), `#!${process.execPath}
const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)))
if (fs.existsSync(${JSON.stringify(boardAfterQuery)})) fs.copyFileSync(${JSON.stringify(boardAfterQuery)}, ${JSON.stringify(boardFile)})
process.stdout.write(fs.readFileSync(${JSON.stringify(answer)}))
`,{mode:0o700})
  const previous = process.env.PATH
  process.env.PATH = bin + delimiter + previous
  t.after(async () => {
    process.env.PATH = previous
    await rm(root,{recursive:true,force:true})
  })
  const receipt = join(pushArea,'20261221-191339-push.log'), audit = join(tools,'ship.log')
  const auditRow = {ticket,at,subcmd:'push',args:['--fast','--repo','example_core'],mode:'detached',pid:300}
  const writeAudit = (...rows) => writeFile(audit,rows.map(row => JSON.stringify(row)).join('\n') + '\n',{mode:0o600})
  const runnerCommand = `/usr/bin/node ${tools}/lib/ship.mjs push ${ticket} --fast --repo example_core --no-copy --no-notify`
  const writeReceipt = async (tail = '[ship runner] ended exit=0', command = runnerCommand) => {
    await writeFile(receipt,`[ship runner] ${first} cwd=${worktree}
[ship runner] ${command}
example_core → origin/${branch}
✔ example_core            pushed (6s)
${tail}
`,{mode:0o600})
    await utimes(receipt,new Date(last),new Date(last))
  }
  await writeAudit(auditRow)
  await writeReceipt()
  await writeFile(answer,JSON.stringify(makeAnswer()))
  const verify = (status, options = {}, run = {}) => verifyEtendoFlowProof({state,commit,startedAt,endedAt,
    run:{task:ticket,adapter:'etendo',flow,prompt,step:1,steps:[{status}],...run},...options})
  return {workspace,state,ticket,repo,branch,base,flow,prompt,startedAt,endedAt,worktree,allowlist,goalFile,goal,boardFile,board,boardAfterQuery,commit,verify,trace,answer,makeAnswer,receipt,auditRow,writeAudit,writeReceipt,runnerCommand}
}
