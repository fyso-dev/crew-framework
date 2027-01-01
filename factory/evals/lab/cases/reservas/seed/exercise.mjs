import { execFileSync } from 'node:child_process'

// Test transport. Only send the service and requests, never the expected responses.
// Run the pure module in a separate process without host functions in its context.
export function exercise(source, tests) {
  const scenarios = tests.map(({ stock, steps }) => [stock, steps.map(([request]) => request)])
  const code = [
    "import { readFileSync } from 'node:fs'",
    "import vm from 'node:vm'",
    'const { source, scenarios } = JSON.parse(readFileSync(0))',
    'const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })',
    'const mod = new vm.SourceTextModule(source, { context })',
    'await mod.link(() => { throw Error("Imports disabled") })',
    'await mod.evaluate({ timeout: 1000 })',
    'context.createInventory = mod.namespace.createInventory',
    // A thrown request is an invalid response. Keep exercising the other scenarios.
    'const calls = JSON.stringify(scenarios) + ".map(([stock, requests]) => { const reserve = createInventory(stock); return requests.map(r => { try { return reserve(r) } catch { return null } }) })"',
    'process.stdout.write(vm.runInContext("JSON.stringify(" + calls + ")", context, { timeout: 1000 }))',
  ].join('\n')
  return JSON.parse(execFileSync(process.execPath, [
    process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission',
    '--experimental-vm-modules', '--max-old-space-size=64',
    '--no-warnings', '--input-type=module', '-e', code,
  ], {
    env: {}, input: JSON.stringify({ source, scenarios }),
    stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024, timeout: 4000, killSignal: 'SIGKILL',
  }))
}
