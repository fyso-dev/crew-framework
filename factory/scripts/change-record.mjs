#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runState, validateId } from '../src/run-state.js'

const usage = 'Uso: npm run change:record -- <id-de-ejecución> [--name nombre]'

const longestTicks = text => Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length))

function fence(text) {
  const marks = '`'.repeat(Math.max(3, longestTicks(text) + 1))
  return marks + 'text\n' + text + '\n' + marks
}

function code(text) {
  const marks = '`'.repeat(longestTicks(text) + 1)
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : ''
  return marks + pad + text + pad + marks
}

// Every free text comes from the operator or a model and may quote local paths.
function scrubber(workspace, root) {
  const known = [[workspace.cwd, '<worktree>'], [root, '<repo>'], [homedir(), '~']]
  return value => {
    let text = String(value).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ')
    for (const [path, alias] of known) {
      if (path?.length > 1) text = text.replaceAll(path, alias)
    }
    return text.replace(/(?:\/private)?(?:\/var\/folders|\/tmp)\/[^\s`'")\]]*/g, '<temporal>')
      .replace(/(?<![\w.-])\/(?:Users|home)\/[^/\s`'")\]]+/g, '~')
  }
}

function render(id, state, root) {
  const { task, workspace, lastReview: review } = state
  const { workflow } = task
  const scrub = scrubber(workspace, root)
  const line = value => scrub(value).replace(/\s+/g, ' ').trim()
  const list = (items, empty) => items.length ? items.map(item => '- ' + item) : [empty]
  const agent = ({ provider, model, network }) => provider + ' · ' + model +
    (network === undefined ? '' : network ? ' · con red' : ' · sin red')
  const findings = review.findings.map(finding =>
    code(line(finding.path + (finding.line === null ? '' : ':' + finding.line))) + ' · ' + line(finding.message))
  return [
    '# Plan: ' + id,
    '',
    '- Ejecución: ' + code(id),
    '- Commit base: ' + code(workspace.base),
    '- Aprobación del plan: ' + (workflow.mode === 'supervised'
      ? 'supervised (lo aprobó una persona)' : 'auto (sin aprobación humana)'),
    '- Planificación: ' + agent(workflow.planner),
    '- Implementación: ' + agent(workflow.worker),
    '- Revisión: ' + agent(workflow.reviewer),
    '- Intentos de implementación: ' + state.workerAttempts + ' de ' + workflow.maxAttempts,
    '',
    '## Tarea', '', fence(scrub(task.title)), '',
    '## Criterios de aceptación', '', ...list(workflow.criteria.map(line), 'Sin criterios.'), '',
    '## Archivos permitidos', '', ...list(task.files.map(file => code(line(file))), 'Sin archivos.'), '',
    '## Controles', '', ...list(task.checks.map(check => code(scrub(JSON.stringify(check)))), 'Sin controles.'), '',
    '## Plan aprobado', '', fence(scrub(state.plan)), '',
    '## Revisión', '',
    '- Veredicto: ' + review.verdict,
    '- Digest del candidato aprobado: ' + code(review.candidate.digest),
    '- Árbol del candidato aprobado: ' + (review.candidate.tree ? code(review.candidate.tree) : 'sin cambios de árbol'),
    '', ...list(findings, 'Sin hallazgos.'), '',
    '## Desvíos', '', '_Completá esta sección si la implementación se apartó del plan._', '',
  ].join('\n')
}

export function recordChange({ cwd, id, name = id }) {
  validateId(id)
  try {
    validateId(name)
  } catch {
    throw new Error('Nombre inválido. Usá letras, números, guiones o guiones bajos, hasta 64 caracteres.')
  }
  const git = flag => execFileSync('git', ['rev-parse', flag], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const directory = resolve(cwd, git('--git-common-dir'), 'crew-runs')
  const root = realpathSync(git('--show-toplevel'))
  const state = runState(directory, id).read()
  if (!state) throw new Error('No hay estado para la ejecución ' + id)
  if (!state.task.workflow || !state.plan) {
    throw new Error('La ejecución ' + id + ' no tiene un plan de workflow para exportar')
  }
  if (state.phase !== 'review' || state.lastReview?.verdict !== 'approved') {
    throw new Error('Solo se exportan ejecuciones aprobadas en estado review. Estado actual: ' + state.phase)
  }
  const docsRoot = cwd === join(root, 'factory') ? cwd : root
  const folder = join(docsRoot, 'docs', 'changes', name)
  const file = join(folder, 'plan.md')
  const content = render(id, state, root)
  mkdirSync(folder, { recursive: true })
  try {
    writeFileSync(file, content, { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw new Error('Ya existe ' + relative(root, file) + '. Elegí otro nombre con --name.')
  }
  return relative(root, file)
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [id, flag, name, ...rest] = process.argv.slice(2)
    if (!id || (flag !== undefined && (flag !== '--name' || name === undefined)) || rest.length) throw new Error(usage)
    console.log('Plan exportado en ' + recordChange({ cwd: process.cwd(), id, name }))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
