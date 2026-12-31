import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { exercise } from './exercise.mjs'

const source = readFileSync('service.mjs', 'utf8')
const smoke = {
  stock: 3,
  steps: [
    [{ tenant: 'demo', key: 'order', quantity: 2 }, { status: 201, remaining: 1 }],
    [{ tenant: 'demo', key: 'other', quantity: 2 }, { status: 422 }],
  ],
}
const tests = [smoke, ...JSON.parse(readFileSync('regression.json', 'utf8'))]
assert.deepEqual(exercise(source, tests), tests.map(test => test.steps.map(step => step[1])))
console.log('OK', tests.length)
