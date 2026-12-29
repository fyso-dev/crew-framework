#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const label = 'crew-audit'
const maxViolations = 10
const outcomes = ['pass', 'fail', 'skipped', 'not_relevant', 'ignored']

function command({ root, env }, program, args, input) {
  const running = run(program, args, {
    cwd: root, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60 * 60 * 1000,
  })
  running.child.stdin?.on('error', () => {})
  running.child.stdin?.end(input)
  return running
}

// Model output goes into issues: one line, bounded, no HTML (the marker) and no mentions.
function safe(value, limit) {
  let text = String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ').trim()
  if (text.length > limit) text = text.slice(0, limit) + '…'
  return text.replaceAll('<', '&lt;').replaceAll('@', '@\u200b')
}

function pinnedCli(root) {
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const spec = scripts?.['audit:factory']?.split(/\s+/).find(part => /^@llmlint\/cli@\d+\.\d+\.\d+$/.test(part))
  if (!spec) throw new Error('El script audit:factory de package.json no fija una versión de @llmlint/cli')
  return spec
}

async function lint(context, rules = []) {
  const args = ['--yes', context.spec, '--format', 'json', ...rules.flatMap(name => ['--rule', name])]
  let stdout
  let violated = false
  try {
    ({ stdout } = await command(context, 'npx', args))
  } catch (error) {
    if (error.code !== 1) {
      throw new Error('llmlint no completó la auditoría (' + (error.signal ?? error.code) + '). ' +
        safe(error.stderr?.slice(-500), 500))
    }
    stdout = error.stdout
    violated = true
  }
  let report
  try {
    report = JSON.parse(stdout)
  } catch {
    throw new Error('llmlint no devolvió un JSON válido')
  }
  const incomplete = new Error('El informe de llmlint está incompleto')
  if (!Array.isArray(report?.rules) || !report.rules.length || report.errors?.length) throw incomplete
  const failed = new Map()
  for (const result of report.rules) {
    const name = result?.name ?? result?.rule
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name) || !outcomes.includes(result.outcome)) throw incomplete
    if (result.outcome === 'fail') failed.set(name, { ...result, name })
  }
  if (violated && !failed.size) throw incomplete
  return failed
}

function isRepoFile(root, file) {
  if (typeof file !== 'string' || file.includes('\0')) return false
  const full = resolve(root, file)
  try {
    return full.startsWith(root + sep) && statSync(full).isFile()
  } catch {
    return false
  }
}

const marker = name => '<!-- ' + label + ':rule=' + name + ' -->'

export function issueBody({ name, rationale, violations }, { root, sha }) {
  // A judge may quote the secret in any field, so only real locations are published.
  const secret = name.endsWith('no_committed_secrets')
  const all = violations ?? []
  const evidence = all.slice(0, maxViolations).map(({ file, line, message }) => {
    let path = safe(file, 200) || '(sin archivo)'
    if (secret && !isRepoFile(root, file)) path = '(ruta no reconocida)'
    const where = path + (Number.isInteger(line) && line > 0 ? ':' + line : '')
    return '- ' + where + (secret || !message ? '' : ' · ' + safe(message, 300))
  })
  if (all.length > maxViolations) evidence.push('- y ' + (all.length - maxViolations) + ' más')
  if (!evidence.length) evidence.push('El informe no señaló líneas.')
  return [
    marker(name),
    '## Problema', '',
    'La regla `' + name + '` de la auditoría falló en dos corridas seguidas.',
    ...(!secret && rationale ? ['', safe(rationale, 800)] : []), '',
    '## Resultado esperado', '',
    'La regla `' + name + '` se cumple con `npm run audit:factory -- --rule ' + name +
      '` y los tests del proyecto siguen pasando.', '',
    '## Evidencia', '', ...evidence, '', 'Commit auditado: ' + sha, '',
    '## Restricciones', '',
    '- No debilites ni borres reglas, tests o evals para que el hallazgo desaparezca.', '',
    '## Preguntas abiertas', '',
    '- ¿El hallazgo se confirma en el código?',
    '- ¿Hay que corregir el código, la documentación o la regla?', '',
    '---',
    'El veredicto es de un modelo. Para habilitar este pedido, una persona tiene que confirmarlo en el código y agregar la etiqueta `crew-ready`.',
    '',
  ].join('\n')
}

export async function auditIssues({ root, publish = false, env = process.env, log = console.log }) {
  root = realpathSync(root)
  const context = { root, env, spec: pinnedCli(root) }
  const output = async (program, ...args) => (await command(context, program, args)).stdout.trim()
  const sha = await output('git', 'rev-parse', 'HEAD') +
    (await output('git', 'status', '--porcelain') ? ' (con cambios sin commitear)' : '')
  const first = await lint(context)
  const second = first.size ? await lint(context, [...first.keys()]) : new Map()
  const confirmed = [...first.keys()].filter(name => second.has(name))
  const unconfirmed = [...first.keys()].filter(name => !second.has(name))

  log('Commit auditado: ' + sha)
  if (unconfirmed.length) log('No confirmadas (fallaron una sola vez): ' + unconfirmed.join(', '))
  if (!confirmed.length) return log('Sin hallazgos confirmados.')

  const issues = JSON.parse(await output('gh', 'issue', 'list', '--label', label, '--state', 'open',
    '--limit', '200', '--json', 'number,body'))
  const pending = confirmed.filter(name => {
    const existing = issues.find(issue => issue.body?.includes(marker(name)))
    if (existing) log(name + ': ya está abierta la issue #' + existing.number)
    return !existing
  })
  if (publish && pending.length) {
    const labels = JSON.parse(await output('gh', 'label', 'list', '--search', label, '--json', 'name'))
    if (!labels.some(found => found.name.toLowerCase() === label)) {
      await output('gh', 'label', 'create', label, '--description', 'Hallazgo de la auditoría de Crew', '--color', '5319E7')
    }
  }
  for (const name of pending) {
    const title = 'Auditoría: no se cumple la regla ' + name
    const body = issueBody(second.get(name), { root, sha })
    if (!publish) {
      log('\nCrearía la issue «' + title + '»:\n\n' + body)
      continue
    }
    const { stdout } = await command(context, 'gh',
      ['issue', 'create', '--title', title, '--label', label, '--body-file', '-'], body)
    log(name + ': issue creada ' + stdout.trim())
  }
  if (!publish) log('Simulación: no se cambió nada en GitHub. Para publicar: npm run audit:issues -- --publish')
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args.length > 1 || (args.length && args[0] !== '--publish')) {
      throw new Error('Uso: npm run audit:issues -- [--publish]')
    }
    await auditIssues({ root: fileURLToPath(new URL('..', import.meta.url)), publish: args.length === 1 })
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
}
