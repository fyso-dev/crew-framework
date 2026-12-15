// Offline reproduction of the repeated failure example and its loss-of-frequency control.
// Run from a source checkout with node crew.mjs run compare node tests/fixtures/compare-tools.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fixture } from './evolution-queue.mjs'

const sha = execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const name = 'failures'
const fx = fixture()
const reference = (key,counts) => {
  const input = Array.from({length:100},(_,i) => i%10 ? 'OK '+key+'-'+i : 'FAIL '+key+'-'+(i%30))
  const output = ['FAIL '+key+'-0','FAIL '+key+'-10','FAIL '+key+'-20']
  if (counts) output.forEach((line,i)=>{ output[i]=[4,3,3][i]+'\t'+line })
  return {input,output}
}
const cli = (args,data,ok=true) => {
  const r = fx.tool(args,data ? JSON.stringify(data) : '')
  assert.equal(r.status===0,ok,r.stderr)
  return JSON.parse(r.stdout)
}
function prepare(counts) {
  const op = counts ? 'count' : 'unique'
  const examples = key => [{input:['FAIL '+key,'ok','FAIL '+key],output:[(counts ? '2\t' : '')+'FAIL '+key]},
    {input:['OK '+key],output:[]}]
  const candidate = cli([counts ? 'revise' : 'make',name,'--spec'],{
    steps:[{op:'include',any:['FAIL']},{op}],examples:examples('design'),
  })
  assert.equal(candidate.stage,'candidate')
  const {receipt} = cli(['test',name],examples('holdout'))
  const approved = cli(['approve',name,receipt])
  assert.equal(approved.active,true)
  return candidate
}

function compare(tool,keys,counts,expectPass) {
  const started = performance.now()
  const cases = keys.map(key=>reference(key,counts))
  const {assessment} = cli(['evaluate',name,tool.proof],{cases},expectPass)
  assert.equal(assessment.quality,expectPass)
  assert.equal(assessment.netTokens,null)
  assert.equal(assessment.firstPositiveUse,null)
  if (expectPass) {
    for (const {input,output} of cases) {
      const result = fx.tool(['run',name,tool.proof],input.join('\n')+'\n')
      assert.equal(result.status,0,result.stderr)
      assert.equal(result.stdout,output.join('\n')+'\n')
    }
  } else {
    assert.equal(assessment.recommendation,'quarantine')
    assert.notEqual(fx.tool(['run',name,tool.proof],'FAIL after quarantine\n').status,0)
  }
  const shown = cli(['show',name])
  assert.equal(shown.active,expectPass)
  assert.equal(shown.runs,2)
  if (expectPass) {
    assert.equal(shown.inputBytes,1614)
    assert.equal(shown.outputBytes,counts ? 70 : 58)
  }
  assert.deepEqual(fx.calls(),[])
  console.log(JSON.stringify({sha,node:process.version,at:new Date().toISOString(),provider:'none',origin:'operator-spec',
    name,proof:tool.proof,revision:tool.revision,stage:shown.stage,criteria:counts ? 'frequencies' : 'distinct',
    samples:keys,operatorApproval:'scripted',providerCalls:0,actualCostUSD:null,
    runs:expectPass ? cases.length : 0,elapsedMs:Math.round(performance.now()-started),assessment}))
}

try {
  const distinct = prepare(false)
  compare(distinct,['A','B'],false,true)
  compare(distinct,['C','D'],true,false)
  const frequencies = prepare(true)
  assert.notEqual(frequencies.proof,distinct.proof)
  compare(frequencies,['E','F'],true,true)
} finally { fx.cleanup() }
