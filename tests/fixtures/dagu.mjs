import assert from 'node:assert/strict'

import {randomBytes} from 'node:crypto'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {join} from 'node:path'

const fixturePort = 59999
const failure = (status, message) => Response.json({message},{status})
const receiptForm = {type:'object',properties:{receipt:{type:'string'}},required:['receipt']}

function readSteps(spec) {
  const graph = JSON.parse(spec)
  assert.deepEqual(Object.keys(graph).sort(),['steps','type'])
  assert.equal(graph.type,'graph')
  assert.ok(Array.isArray(graph.steps) && graph.steps.length)
  return graph.steps.map((step,index) => {
    const id = 'stage_'+(index+1)
    const pushBack = step.with?.push_back
    assert.deepEqual(step,{
      id, action:'human.task', depends:index ? ['stage_'+index] : [],
      with:{prompt:'Crew stage '+(index+1),form:receiptForm,...(pushBack ? {
        push_back:{rewind_to:pushBack.rewind_to,form:receiptForm},
      } : {})},
    })
    if (pushBack) assert.ok(graph.steps.slice(0,index).some(step => step.id === pushBack.rewind_to))
    return {
      step:{id,name:id,depends:step.depends,humanTask:{
        prompt:step.with.prompt,form:receiptForm,...(pushBack ? {
          pushBack:{rewindTo:pushBack.rewind_to,form:receiptForm},
        } : {}),
      }},
      statusLabel:index ? 'not_started' : 'waiting',
      approvalIteration:0,
    }
  })
}

function simulator({port,password}) {
  const api = new URL('http://127.0.0.1:'+port+'/api/v1')
  const authorization = 'Basic '+Buffer.from('crew:'+password).toString('base64')
  const starts = []
  const mutations = []
  const runs = new Map()
  const errors = []
  const removed = []
  const control = {
    starts, mutations, errors, removed,
    // When each human task completion was requested, and how many of the next ones Dagu refuses.
    attempts:[],
    refusals:0,
    // Real Dagu queues a resumed run before its next checkpoint opens. A queued run can be taken off the queue.
    queueCompletions:false,
    offline:false,
    loseStartResponse:false,
    loseMutationResponse:false,
    // Real Dagu answers 404 for a moment for a run its queue is resuming. How many reads of an existing run to answer
    // that way: from now on, or once the next transition is accepted.
    missingReads:0,
    missingReadsAfterMutation:0,
    inspect:details => details,
    // Runs Dagu has lost for good, by run ID.
    hidden:() => false,
  }
  const fetch = async (input,init) => {
    if (control.offline) throw TypeError('Dagu fixture is offline')
    try {
      const request = new Request(input,init)
      const url = new URL(request.url)
      assert.equal(url.origin,api.origin)
      assert.equal(request.headers.get('authorization'),authorization)
      assert.ok(url.pathname.startsWith(api.pathname + '/'))
      const [resource,name,id,subresource,nodeId,verb,...rest] = url.pathname.slice(api.pathname.length+1).split('/').map(decodeURIComponent)
      assert.equal(resource,'dag-runs')
      assert.deepEqual(rest,[])
      if (request.method === 'POST' && !name) {
        assert.equal(url.search,'')
        const body = await request.json()
        const {spec,name,dagRunId} = body
        assert.deepEqual(Object.keys(body).sort(),['dagRunId','name','spec'])
        assert.match(name,/^[a-zA-Z0-9_-]{1,39}$/,'Dagu requires names shorter than 40 characters')
        assert.match(dagRunId,/^[a-zA-Z0-9_-]+$/)
        const key = name+'/'+dagRunId
        if (runs.has(key)) return failure(409,'Existing run')
        const nodes = readSteps(spec)
        starts.push(body)
        runs.set(key,{name,dagRunId,statusLabel:'waiting',nodes})
        if (control.loseStartResponse) {
          control.loseStartResponse = false
          return failure(503,'The initial response was lost')
        }
        return Response.json({dagRunId})
      }
      const run = runs.get(name+'/'+id)
      if (!run) return failure(404,'DAG run not found')
      if (!subresource) {
        assert.equal(request.method,'GET')
        assert.equal(url.search,'')
        if (control.hidden(id)) return failure(404,'DAG run not found')
        if (control.missingReads) {
          control.missingReads--
          return failure(404,'DAG run not found')
        }
        return Response.json({dagRunDetails:control.inspect(structuredClone(run))})
      }
      if (subresource === 'dequeue') {
        assert.equal(request.method,'GET')
        assert.equal(url.search,'')
        if (run.statusLabel !== 'queued') return failure(400,'DAGRun status is not queued')
        runs.delete(name+'/'+id)
        removed.push(id)
        return new Response('')
      }
      assert.equal(subresource,'human-tasks')
      assert.equal(request.method,'POST')
      assert.ok(['complete','push-back'].includes(verb))
      const node = run.nodes.find(node => node.step.id === nodeId)
      assert.ok(node,'Human task must exist in this run')
      const body = await request.json()
      assert.deepEqual(Object.keys(body),['receipt'])
      assert.match(body.receipt,/^[a-zA-Z0-9_-]+$/)
      if (verb === 'complete') {
        control.attempts.push({nodeId,at:Date.now()})
        if (control.refusals) {
          control.refusals--
          return failure(409,'Human task is not waiting')
        }
      }
      const iteration = node.approvalIteration
      const expectedIteration = url.searchParams.get('expectedIteration')
      const response = {dagName:name,dagRunId:id,stepId:nodeId}
      if (verb === 'complete') assert.equal(url.search,'')
      else {
        assert.ok(node.step.humanTask.pushBack)
        assert.match(expectedIteration,/^\d+$/)
        assert.deepEqual([...url.searchParams.keys()],['expectedIteration'])
      }
      if (verb === 'complete' && node.statusLabel === 'succeeded' && node.approvalInputs?.receipt === body.receipt)
        return Response.json(response)
      if (verb === 'push-back' && node.statusLabel !== 'waiting') {
        const previous = node.pushBackHistory?.find(record => record.iteration === Number(expectedIteration)+1)
        if (previous?.inputs.receipt === body.receipt)
          return Response.json({...response,rewindTo:previous.rewindTo,iteration:previous.iteration})
      }
      if (node.statusLabel !== 'waiting' || run.statusLabel !== 'waiting')
        return failure(409,'Human task is not waiting')
      if (verb === 'complete') {
        node.statusLabel = 'succeeded'
        node.approvalInputs = body
        const next = run.nodes[run.nodes.indexOf(node)+1]
        if (control.queueCompletions) run.statusLabel = 'queued'
        else if (next) next.statusLabel = 'waiting'
        else run.statusLabel = 'succeeded'
      } else {
        if (Number(expectedIteration) !== iteration) return failure(409,'Iteration changed')
        const rewindTo = node.step.humanTask.pushBack.rewindTo
        const target = run.nodes.findIndex(node => node.step.id === rewindTo)
        const rewound = run.nodes.slice(target)
        const nextIteration = Math.max(...rewound.map(reset => reset.approvalIteration)) + 1
        for (const reset of rewound) {
          reset.statusLabel = 'not_started'
          reset.approvalIteration = nextIteration
          delete reset.approvalInputs
        }
        run.nodes[target].statusLabel = 'waiting'
        const history = {iteration:node.approvalIteration,inputs:body,rewindTo}
        node.pushBackHistory = [...(node.pushBackHistory ?? []),history]
        Object.assign(response,{rewindTo,iteration:node.approvalIteration})
      }
      mutations.push({verb,nodeId,receipt:body.receipt,iteration})
      if (control.missingReadsAfterMutation) {
        control.missingReads = control.missingReadsAfterMutation
        control.missingReadsAfterMutation = 0
      }
      if (!control.loseMutationResponse) return Response.json(response)
    } catch (error) {
      errors.push(error)
      throw error
    }
    control.loseMutationResponse = false
    throw TypeError('Dagu fixture committed the transition but lost the response')
  }
  return {control,fetch}
}

const connectionFile = state => join(state,'scheduler','dagu','connection.json')

export async function mockDagu(t,state) {
  await shortenMissingRunWaits(t)
  const home = join(state,'scheduler','dagu')
  await mkdir(home,{recursive:true,mode:0o700})
  const connection = {port:fixturePort,password:randomBytes(32).toString('hex')}
  await writeFile(connectionFile(state),JSON.stringify(connection),{mode:0o600,flag:'wx'})
  return mockDaguConnection(t,connection)
}

const shortened = new WeakSet()

// The simulator counts reads, so the time between them proves nothing. Restored for tests that use a real Dagu.
async function shortenMissingRunWaits(t) {
  if (shortened.has(t)) return
  shortened.add(t)
  const {missingRunWaits} = await import('../../crew-ui/dagu.mjs')
  const waits = missingRunWaits.splice(0,missingRunWaits.length,...missingRunWaits.map(() => 1))
  t.after(() => missingRunWaits.splice(0,missingRunWaits.length,...waits))
}

// What each test replaced, and its simulators. Its hooks run in the order they were registered, so one hook per
// simulator, each putting back what it replaced, would leave the first simulator behind.
const mocked = new WeakMap()

function mockDaguConnection(t,connection) {
  const {control,fetch} = simulator(connection)
  let test = mocked.get(t)
  if (!test) {
    mocked.set(t,test = {originalFetch:globalThis.fetch, controls:[]})
    t.after(() => {
      globalThis.fetch = test.originalFetch
      for (const {errors} of test.controls) assert.deepEqual(errors,[])
    })
  }
  test.controls.push(control)
  globalThis.fetch = fetch
  return control
}

// A child made with preloadDagu has runs of its own. Processes that have to see the same ones ask this process's
// simulator over loopback: serveDagu here, after mockDagu, and joinDagu in each child.
export async function serveDagu(t) {
  const send = globalThis.fetch
  const server = createServer(async (incoming,outgoing) => {
    try {
      const chunks = []
      for await (const chunk of incoming) chunks.push(chunk)
      const response = await send('http://127.0.0.1:'+fixturePort+incoming.url,{method:incoming.method,
        headers:{authorization:incoming.headers.authorization ?? ''},...(chunks.length && {body:Buffer.concat(chunks)})})
      const body = Buffer.from(await response.arrayBuffer())
      outgoing.writeHead(response.status,Object.fromEntries(response.headers))
      outgoing.end(body)
    } catch { outgoing.destroy() }
  })
  await new Promise(done => server.listen(0,'127.0.0.1',done))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return 'http://127.0.0.1:'+server.address().port
}

export function joinDagu(bridge) {
  const send = globalThis.fetch
  globalThis.fetch = async (input,init) => {
    const request = new Request(input,init)
    const url = new URL(request.url)
    if (url.port !== String(fixturePort)) return send(input,init)
    const body = await request.arrayBuffer()
    return send(bridge+url.pathname+url.search,{method:request.method,headers:request.headers,signal:request.signal,
      ...(body.byteLength && {body})})
  }
}

export async function preloadDagu(state) {
  const connection = JSON.parse(await readFile(connectionFile(state),'utf8'))
  mockDaguConnection({after:verify => process.once('beforeExit',verify)},connection)
}

// The owner-terminal and direct MCP entrypoints run in different processes
// but resolve the same connection file inside the disposable local project.
export function daguChildEnv(previous) {
  const script = 'import {preloadDagu} from '+JSON.stringify(import.meta.url)+
    '; await preloadDagu(process.cwd()+"/.crew")'
  const preload = '--import=data:text/javascript,'+encodeURIComponent(script)
  return {...previous,NODE_OPTIONS:[previous.NODE_OPTIONS,preload].filter(Boolean).join(' ')}
}
