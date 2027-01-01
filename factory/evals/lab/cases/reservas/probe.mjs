// This file runs in a disposable Node process with no filesystem grant.
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// Executed inside the service's context. No host functions or expected answers.
function play(createInventory, scenarios) {
  return scenarios.map(({ stocks, calls }) => {
    const inventories = new Map()
    return calls.map(([index, request]) => {
      try {
        if (!inventories.has(index)) {
          // A failed construction is an observed failure. Never retry it.
          inventories.set(index, null)
          inventories.set(index, createInventory(stocks[index]))
        }
        const reserve = inventories.get(index)
        // Snapshot each response before another call can mutate it.
        return JSON.parse(JSON.stringify(reserve(request)))
      } catch {
        return null
      }
    })
  })
}

const { source, scenarios } = JSON.parse(readFileSync(0))
const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
const mod = new vm.SourceTextModule(source, { context })
await mod.link(() => { throw Error('Imports disabled') })
await mod.evaluate({ timeout: 1000 })
context.createInventory = mod.namespace.createInventory
context.requests = JSON.stringify(scenarios)
const script = 'JSON.stringify((' + play.toString() + ')(createInventory, JSON.parse(requests)))'
process.stdout.write(vm.runInContext(script, context, { timeout: 1000 }))
