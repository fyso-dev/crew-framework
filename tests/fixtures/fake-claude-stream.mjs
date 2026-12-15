#!/usr/bin/env node
// Fake Claude CLI for operator tests. Logs its argv to FAKE_LOG, reads the prompt from stdin, then plays FAKE_SCRIPT (a JSON file):
// [{after: <ms before this line>, out: <object printed as one stream-json line> | <string printed raw>}, ...]
// Without a script it prints a single legacy JSON result. FAKE_FAIL (a file) makes it exit 1 after the script. The prompt is echoed in `{{prompt}}`.
import fs from 'node:fs'
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({argv:process.argv.slice(2), cwd:process.cwd()}) + '\n')
let input = ''
process.stdin.on('data', chunk => input += chunk).on('end', async () => {
  const script = process.env.FAKE_SCRIPT && fs.existsSync(process.env.FAKE_SCRIPT) ? JSON.parse(fs.readFileSync(process.env.FAKE_SCRIPT, 'utf8')) : null
  if (!script) { process.stdout.write(JSON.stringify({result:'echo:' + input})); return }
  for (const step of script) {
    if (step.after) await new Promise(done => setTimeout(done, step.after))
    const line = typeof step.out === 'string' ? step.out : JSON.stringify(step.out)
    process.stdout.write(line.replaceAll('{{prompt}}', input.replace(/[\\"]/g, '')) + '\n')
  }
  if (process.env.FAKE_FAIL && fs.existsSync(process.env.FAKE_FAIL)) process.exit(1)
})
