// Explicit offline export of private checked-out copies. No receipt is rewritten.
import { lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { isDeepStrictEqual } from 'node:util'
import { UsageError } from '../../lib/harness.mjs'
import { grade } from '../inventory/case.mjs'
import { exportSuite } from '../inventory/presentation.mjs'
import { readSuite } from '../inventory/suite.mjs'
import { fixedNames, makeSourceEvidence, sourceManifest, sourceNames, verifyCandidateSources,
  verifySourceManifest } from './source.mjs'
import { readSnapshot, trustedSeed, verifyVisible } from './snapshot.mjs'

const invalid = message => { throw new UsageError(message) }

function findSnapshot(root, run) {
  const alias = run.ticket === 'T04' ? 'T04-' + run.memory : run.ticket
  for (const id of [run.runId, alias]) {
    const dir = join(root, id)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isDirectory()) invalid('La copia privada de la entrega debe ser un directorio')
    return dir
  }
  return null
}

export async function backfillSources(report, root) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) invalid('Usá un directorio de copias privadas existente')
  const fixed = readSnapshot(trustedSeed, fixedNames)
  const binding = sourceManifest(fixed)
  const config = { ...report.config, sourceEvidence: report.config.sourceEvidence ?? binding }
  verifySourceManifest(config)
  if (!isDeepStrictEqual(binding, config.sourceEvidence)) invalid('El verificador fijo difiere de la semilla registrada')

  const runs = []
  for (const run of report.runs) {
    const dir = run.accepted !== null && run.candidate?.tree && !run.evidence ? findSnapshot(root, run) : null
    if (!dir) {
      runs.push(run)
      continue
    }
    if (!isDeepStrictEqual(readdirSync(dir).sort(), [...fixedNames, ...sourceNames].sort())) {
      invalid('La copia no contiene exactamente los archivos de la entrega')
    }
    if (!isDeepStrictEqual(sourceManifest(readSnapshot(dir, fixedNames)), binding)) {
      invalid('Los archivos fijos de la copia difieren de la semilla registrada')
    }
    const files = readSnapshot(dir, sourceNames)
    verifyCandidateSources(config, run.candidate, files)
    const visible = verifyVisible(files)
    if (typeof run.visible === 'boolean' && (visible.status === 'passed') !== run.visible) {
      invalid('La nueva verificación visible difiere del recibo sellado')
    }
    const graded = await grade(run.ticket, files, { evidence: true, mode: 'revalidation' })
    const checks = graded.checks ?? graded
    if (!isDeepStrictEqual(Object.keys(checks).sort(), [...run.checkKeys].sort()) ||
        Object.values(checks).some(value => typeof value !== 'boolean') ||
        (run.checks && !isDeepStrictEqual(run.checks, checks))) invalid('La revalidación externa difiere del recibo sellado')
    const evidence = makeSourceEvidence(config, run, files, {
      origin: 'revalidated', trace: graded.validations ?? [], checks, visible,
    })
    runs.push({ ...run, evidence })
  }
  return { ...report, runs }
}

async function main(args) {
  const text = { type: 'string' }
  const { values } = parseArgs({ args, options: { report: text, sources: text, export: text } })
  if (!values.report || !values.sources || !values.export) {
    invalid('Usá --report <recibos> --sources <copias privadas> --export <directorio nuevo>')
  }
  const report = await backfillSources(readSuite(values.report), resolve(values.sources))
  if (!report.runs.some(run => run.evidence)) invalid('No hay copias privadas para entregas verificadas')
  exportSuite(report, resolve(values.export))
  console.log('Informe de inventario exportado con evidencia de ' + report.runs.filter(run => run.evidence).length + ' entregas.')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof UsageError ? error.message : 'No se pudo revalidar y exportar el informe de inventario')
    process.exitCode = error instanceof UsageError ? 3 : 2
  })
}
