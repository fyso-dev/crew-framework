#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkDispatch, inspectStandby } from './lab/standby/workers-ai.mjs'
import { report } from './lab/standby/report.mjs'

const help = [
  'Respaldo de Crew Factory · Workers AI',
  'Actions manual en main. El modo catalog consulta solo metadatos.',
  'El modo smoke requiere confirmar Free, cuota disponible e historial antes de una única solicitud.',
  'Probá sin red con node --test factory/test/workers-ai.test.js',
  'Ver factory/evals/lab/README.md para los controles de acceso y recuperación.',
].join('\n')

async function main([mode, ...extra], env) {
  if (mode === '--help' && !extra.length) return console.log(help)
  if (!['--verify', '--actions'].includes(mode) || extra.length) throw Error()
  checkDispatch(env, new Date())
  const id = env.GITHUB_RUN_ID + '-1-' + env.GITHUB_SHA
  const dir = join(env.RUNNER_TEMP, 'crew-standby')
  const write = (name, text) => writeFileSync(join(dir, name), text, { flag: 'wx', mode: 0o600, flush: true })
  const mark = id + '-' + env.LAB_CHECK
  if (mode === '--verify') {
    if ('CLOUDFLARE_API_TOKEN' in env || 'CLOUDFLARE_ACCOUNT_ID' in env) throw Error()
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (git('rev-parse', 'HEAD') !== env.GITHUB_SHA || git('rev-parse', 'origin/main') !== env.GITHUB_SHA ||
        git('status', '--porcelain')) throw Error()
    mkdirSync(dir, { mode: 0o700 })
    write('verified', mark)
    return
  }
  // No subprocesses in the credentialed step. Reserve this run before any
  // metadata requests, and preserve a separate claim before any inference.
  if (readFileSync(join(dir, 'verified'), 'utf8') !== mark) throw Error()
  write('started', mark)
  const json = data => JSON.stringify(data, null, 2) + '\n'
  const receipt = await inspectStandby(env, claim => write('reservation.json', json(claim)))
  write('receipt.json', json(receipt))
  const { markdown, html } = report(receipt)
  write('report.md', markdown)
  write('crew-standby-' + id + '.html', html)
  if (receipt.outcome !== (receipt.mode === 'catalog' ? 'catalog-verified' : 'smoke-verified')) process.exitCode = 2
}

main(process.argv.slice(2), process.env).catch(() => {
  console.error('No se pudo verificar el despacho o completar el diagnóstico. Conservá cualquier reserva sin reenviar.')
  process.exitCode = 2
})
