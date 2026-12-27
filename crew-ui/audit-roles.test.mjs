import assert from 'node:assert/strict'
import test from 'node:test'
import {auditGraph} from './audit-graph.mjs'
import {explain} from './audit-rules.mjs'
import {withVerdicts} from './audit-standard.mjs'

const neutral = {edits:false,reviews:false}
const writer = {edits:true,reviews:false}
const reviewer = {edits:false,reviews:true}
const steps = [
  {status:'discovery',agent:'scout'},
  {status:'assemble',agent:'author'},
  {status:'inspect',agent:'critic',onRejected:'discovery'},
  {status:'publish',agent:'courier'},
]
const roles = {scout:neutral,author:writer,critic:reviewer,courier:neutral}
function check(flow,capabilities,policy = {}) {
  const names = new Set(flow.map(s => s.agent))
  const labels = Object.fromEntries(flow.map(s => [s.status,s.status]))
  const files = new Map([
    ['.crew/config.json',JSON.stringify({audit:{roles:capabilities}})],
    ['.crew/flows.json',JSON.stringify({build:flow})],
    ['.crew/workflow.json',JSON.stringify({labels,flowPolicy:{strict:true},...policy})],
    ...[...names].map(role => ['.crew/agents/'+role+'.md','Role']),
  ])
  const findings = []
  const {graph} = auditGraph(files,id => findings.push(id))
  return {item:graph[0],findings}
}

test('custom stages use the declared capabilities of real Crew roles and expose no project names', () => {
  const {item,findings} = check(steps,roles)
  assert.deepEqual(findings,[])
  assert.deepEqual(item.review,{state:'pass'})
  assert.equal(item.steps[2].onRejected,1)
  assert.equal(item.steps[2].reviews,true)
  assert.equal(item.steps[1].edits,true)
  assert.doesNotMatch(JSON.stringify(item),/critic|inspect|discovery|courier|assemble/)
  const {courier,...incomplete} = roles
  assert.deepEqual(check(steps,incomplete).findings,['review-unmapped'])
  assert.deepEqual(check(steps,{...roles,courier:writer}).item.review,{state:'gap',path:[1,2,3,4]})
  assert.deepEqual(check(steps,{...roles,critic:neutral}).findings,['review-bypass'])
})

test('each editor needs another role to review the outstanding changes, including after a return', () => {
  const multiple = [
    {status:'dev',agent:'alpha'},
    {status:'docs',agent:'beta'},
    {status:'review',agent:'alpha',onRejected:'dev'},
    {status:'inspect',agent:'beta',onRejected:'docs'},
  ]
  assert.deepEqual(check(multiple,{beta:reviewer}).findings,[])
  assert.deepEqual(check(multiple.slice(0,3)).findings,['review-bypass'])
  const same = [{status:'dev',agent:'alpha'},{status:'inspect',agent:'Alpha'}]
  assert.deepEqual(check(same,{Alpha:reviewer}).findings,['review-bypass'])
  assert.deepEqual(check(steps,{...roles,critic:{edits:true,reviews:true}}).findings,['review-bypass'])
})

test('role metadata cannot suppress native edits or promote QA and interactive work to review', () => {
  for (const status of ['dev','docs']) {
    const edits = {status,agent:'maker'}
    assert.deepEqual(check([edits],{maker:neutral}).findings,['review-bypass'])
    const qa = {status:'qa',agent:'checker'}
    assert.deepEqual(check([edits,qa],{checker:reviewer}).findings,['review-bypass'])
    assert.deepEqual(check([edits,{status:'review',agent:'checker'}],{checker:neutral}).findings,['review-bypass'])
  }
  const talk = [...steps]
  talk[2] = {...talk[2],interactive:true}
  assert.deepEqual(check(talk,roles).findings,['review-bypass'])
})

test('invalid or stale role maps give no pass and unknown steps do not imply approval', () => {
  for (const invalid of [null,[],{...roles,critic:{edits:false}},{...roles,critic:{...reviewer,permissions:true}},
    {...roles,critic:{reviews:'yes',edits:false}},{...roles,absent:reviewer}]) {
    const {item,findings} = check(steps,invalid)
    assert.equal(item.review.state,'unknown')
    assert.ok(findings.includes('invalid-capabilities'))
    assert.ok(findings.includes('review-unmapped'))
  }
  assert.deepEqual(check(steps,undefined).findings,['review-unmapped'])
  assert.deepEqual(check(steps,{...roles,author:neutral}).findings,['review-unmapped'])
})

test('manual transitions cannot bypass a custom review role even when the template is safe', () => {
  const manual = {
    labels:{discovery:'Read',assemble:'Write',inspect:'Review',publish:'Ship',done:'Done'},
    roles:Object.fromEntries(steps.map(s => [s.status,s.agent])),
    flowPolicy:{strict:false},
    transitions:{discovery:['assemble'],assemble:['inspect'],inspect:['discovery','publish'],publish:['done']},
  }
  assert.deepEqual(check(steps,roles,manual).findings,[])
  manual.transitions.assemble.push('publish')
  assert.deepEqual(check(steps,roles,manual).findings,['manual-bypass'])
})

test('neutral roles extend the native stages without redeclaring the author or reviewer', () => {
  const flow = [
    {status:'prepare',agent:'coordinator'},
    {status:'dev',agent:'builder'},
    {status:'review',agent:'reader',onRejected:'prepare'},
    {status:'qa',agent:'checker',onRejected:'prepare'},
    {status:'deliver',agent:'publisher'},
  ]
  const capabilities = {coordinator:neutral,publisher:neutral}
  assert.deepEqual(check(flow,capabilities).item.review,{state:'pass'})
  assert.deepEqual(check(flow,{...capabilities,publisher:writer}).item.review,{state:'gap',path:[1,2,3,4,5]})
  assert.deepEqual(check(flow,{...capabilities,checker:writer}).findings,['review-bypass'])
  assert.deepEqual(check(flow,capabilities,{transitions:{prepare:['dev']}}).findings,['invalid-path','review-unmapped'])
})

test('a manual review label alone cannot prove an independent reviewer', () => {
  const flow = [{status:'dev',agent:'builder'},{status:'check',agent:'critic'}]
  const capabilities = {critic:reviewer}
  const manual = {
    labels:{dev:'Develop',check:'Check',review:'Manual review',done:'Done'},
    transitions:{dev:['check','review'],check:['done'],review:['done']},
    flowPolicy:{strict:false},
  }
  const result = check(flow,capabilities,manual)
  assert.equal(result.item.review.state,'pass')
  assert.deepEqual(result.findings,['manual-bypass'])
  assert.deepEqual(check(flow,capabilities,{...manual,roles:{review:'builder'}}).findings,['manual-bypass'])
  assert.deepEqual(check(flow,capabilities,{...manual,roles:{review:'critic'}}).findings,[])

  // In a native template the reviewer is already identified by the flow.
  const native = [flow[0],{status:'review',agent:'critic'}]
  assert.deepEqual(check(native,undefined,{...manual,transitions:{dev:['review'],review:['done']}}).findings,[])
})

test('an unknown role cannot hide a later definite bypass or establish a review', () => {
  const unknown = {status:'prepare',agent:'coordinator'}
  const dev = {status:'dev',agent:'builder'}
  const qa = {status:'qa',agent:'tester'}
  const review = {status:'review',agent:'reader'}
  const docs = {status:'docs',agent:'writer'}
  const sameAuthor = {...unknown,agent:dev.agent}
  const interactive = {...unknown,interactive:true}
  for (const flow of [[unknown,dev],[unknown,dev,qa],[dev,unknown,docs],[dev,sameAuthor],[docs,interactive]]) {
    const {item,findings} = check(flow)
    assert.deepEqual(item.review,{state:'gap',path:flow.map((_,i) => i+1)})
    assert.deepEqual(findings,['review-bypass'])
    const row = {static:'gap',declaration:{kind:'skip',state:'current',on:'2026-12-26'},
      findings:findings.map(id => explain({id})),runtime:{findings:[]}}
    withVerdicts({checkedAt:'2026-12-26T12:00:00.000Z',snapshot:{clean:true},rows:[row]})
    assert.equal(row.state,'fail')
    assert.equal(row.onWord,false)
  }
  for (const flow of [[dev,unknown],[dev,unknown,qa],[unknown,dev,review]]) {
    assert.deepEqual(check(flow).findings,['review-unmapped'])
  }
})
