import { asText, transform } from './tool-recipe.mjs'
import { digest } from './tool-registry.mjs'

const keys = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(k => allowed.includes(k))
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12
const lines = value => Array.isArray(value) && value.length <= 50000 &&
  value.every(line => typeof line === 'string' && !/[\0\r\n]/.test(line))

// Check the output independently of operator-reported costs. Return only
// aggregates and digests. Never estimate tokens from byte counts.
export function evaluateTool(tool, input) {
  if (!keys(input,['cases','setupTokens']) || !Array.isArray(input.cases) ||
      input.cases.length < 2 || input.cases.length > 100 ||
      (input.setupTokens !== undefined && !count(input.setupTokens))) throw Error('Invalid comparison')
  if (!Array.isArray(tool.holdoutInputs)) throw Error('Revise and test again before comparing')
  const seen = new Set([...tool.inputs,...tool.holdoutInputs])
  const fields = ['baselineTokens','toolTokens','rereadTokens']
  let known = count(input.setupTokens), accepted = 0, inputBytes = 0, outputBytes = 0
  let baseline = 0, use = 0, rereads = 0, firstPositive = null
  const start = performance.now()
  for (const [index,row] of input.cases.entries()) {
    if (!keys(row,['input','output',...fields]) || !lines(row.input) || !lines(row.output) ||
        fields.some(field => row[field] !== undefined && !count(row[field]))) throw Error('Invalid comparison case')
    const id = digest(row.input)
    if (seen.has(id)) throw Error('Use distinct cases outside the design and approval sets')
    seen.add(id)
    inputBytes += Buffer.byteLength(asText(row.input))
    try {
      const output = asText(transform(tool.steps,row.input))
      outputBytes += Buffer.byteLength(output)
      if (output === asText(row.output)) accepted++
    } catch { /* An unprocessable case cannot demonstrate preserved quality. */ }
    known &&= fields.every(field => count(row[field]))
    if (known) {
      baseline += row.baselineTokens
      rereads += row.rereadTokens
      use += row.toolTokens + row.rereadTokens
      if (firstPositive === null && baseline - use > input.setupTokens) firstPositive = index + 1
    }
  }
  const cases = input.cases.length
  const quality = accepted === cases
  const net = known && quality ? baseline - use - input.setupTokens : null
  const difference = baseline-use
  return {cases,accepted,quality,inputBytes,outputBytes,durationMs:Math.round(performance.now()-start),
    suite:digest(input),source:known ? 'operator-paired' : 'unmeasured',
    baselineTokens:known ? baseline : null,usageTokens:known ? use : null,
    setupTokens:input.setupTokens ?? null,rereadTokens:known ? rereads : null,
    netTokens:net,netPercent:net !== null && baseline ? 100*net/baseline : null,
    firstPositiveUse:net !== null ? firstPositive : null,
    projectedPositiveUse:net !== null && difference > 0 ? Math.floor(input.setupTokens*cases/difference)+1 : null,
    recommendation:!quality ? 'quarantine' : !known ? 'measure' : net > 0 ? 'keep' : 'revise-or-retire'}
}
