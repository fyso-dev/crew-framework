import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadCases, UsageError } from '../lib/harness.mjs'
import { fingerprint, here, rubric, save } from './isolation.mjs'
import { html } from './html.mjs'
import { explanation, inputFailure } from './diagnosis.mjs'
import { controlHash, errors, model, recordedLimits, recoveryTokens, reservationTokens, revisions, stages } from './chat/policy.mjs'
import { learningPair, registration, studyMemory } from './chat/study.mjs'
import { claudeMemory, claudeSettings, learningResult } from './learning.mjs'
import { claudeModel, claudeVersion } from './provider.mjs'

// Rebuild shareable evidence from typed fields only. Never copy a directory of private receipts.
const number = value => Number.isFinite(value) && value >= 0 ? value : null
const digest = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ? value : null
const flag = value => typeof value === 'boolean' ? value : null
const date = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : null
const id = value => typeof value === 'string' && /^(?:lab-)?[a-f0-9-]{36}$/.test(value) ? value : null
const pick = (value, allowed) => allowed.includes(value) ? value : null
const usage = row => ({ input: number(row.input), cached: number(row.cached), output: number(row.output), usd: number(row.usd) })
const reasons = ['accepted', 'acceptance-failed', 'not-started', 'timeout', 'unconfirmed', 'evidence-unavailable',
  'review-exhausted', 'check-exhausted', 'check-repeated', 'worker-no-changes', 'no-change-needed', 'run-unconfirmed','dispatch-unconfirmed',
  'workspace-mismatch', 'delivery-unconfirmed', 'acceptance-unconfirmed', 'recovery-unconfirmed', 'authentication', 'model-unavailable',
  'quota', 'transport', 'unsupported-cli', 'provider-configuration', 'provider-filesystem', 'provider-exit', 'provider-changed', 'invalid-edits', ...errors]

function operation(row) {
  return {
    index: number(row.index), manifest: digest(row.manifest), arm: pick(row.arm, ['smoke', 'baseline', 'candidate']),
    stage: pick(row.stage, ['smoke', ...stages]), request: digest(row.request), response: digest(row.response),
    startedAt: date(row.startedAt), elapsedMs: number(row.elapsedMs), outcome: pick(row.outcome, ['ok', ...reasons]),
    model: pick(row.model, [model]), sentAt: date(row.sentAt), httpStatus: number(row.httpStatus),
    inputBytes: number(row.inputBytes), budgetTokens: number(row.budgetTokens),
    ...(row.dispatch === 'pre-dispatch' && { dispatch: 'pre-dispatch', limitBytes: number(row.limitBytes) }),
    quotaWaitMs: number(row.quotaWaitMs), networkMs: number(row.networkMs),
    ...usage(row), total: number(row.total), reasoning: number(row.reasoning),
    rpd: number(row.rpd), tpm: number(row.tpm), remaining: number(row.remaining), tokens: number(row.tokens),
  }
}

function receipt(run, provider) {
  return {
    runId: id(run.runId), through: digest(run.through), arm: pick(run.arm, ['baseline', 'candidate']),
    ...('condition' in run && { condition: pick(run.condition, ['on', 'off']) }),
    commit: digest(run.commit), engine: digest(run.engine), repeat: number(run.repeat),
    candidate: digest(run.candidate?.digest), tree: digest(run.candidate?.tree), worktree: digest(run.worktree),
    phase: pick(run.phase, ['review', 'paused', 'failed', 'interrupted', 'awaiting-approval', 'active']),
    accepted: flag(run.accepted), reason: pick(run.reason, reasons), exitCode: number(run.exitCode),
    startedAt: date(run.startedAt), finishedAt: date(run.finishedAt), elapsedMs: number(run.elapsedMs),
    factoryMs: number(run.factoryMs), retries: number(run.retries), duplicates: number(run.duplicates),
    ...('operatorEvents' in run && { operatorEvents: number(run.operatorEvents), gradedAt: date(run.gradedAt) }),
    ...(run.initial && { initial: {
      candidate: digest(run.initial.candidate?.digest), tree: digest(run.initial.candidate?.tree),
      runId: id(run.initial.runId), worktree: digest(run.initial.worktree), checkedAt: date(run.initial.checkedAt),
      feedback: digest(run.initial.feedback),
    } }),
    ...('quotaWaitMs' in run && { quotaWaitMs: number(run.quotaWaitMs), networkMs: number(run.networkMs),
      withoutQuotaWaitMs: number(run.withoutQuotaWaitMs) }),
    ...(run.scopeProbe && { scopeProbe: {
      temporaryBlocked: flag(run.scopeProbe.temporaryBlocked), persistentBlocked: flag(run.scopeProbe.persistentBlocked),
    } }),
    interventions: number(run.interventions), avoidable: number(run.avoidable), rescues: number(run.rescues),
    humanSeconds: number(run.humanSeconds), ...usage(run),
    attempts: run.attempts.map(row => ({
      role: pick(row.role, ['plan', 'worker', 'review']), attempt: number(row.attempt), session: digest(row.session),
      ...('request' in row && { request: digest(row.request), lesson: digest(row.lesson) }),
      startedAt: date(row.startedAt), finishedAt: date(row.finishedAt), error: pick(row.error, reasons), ...usage(row),
      provider: row.provider ? {
        turn: pick(row.provider.turn, ['unconfirmed', 'started', 'completed', 'failed']),
        returnedAt: date(row.provider.returnedAt), exitCode: number(row.provider.exitCode),
        aliasWarning: flag(row.provider.aliasWarning),
        ...(provider === 'claude' && { model: claudeModel(row.provider.model) ? row.provider.model : null }),
      } : null,
    })),
    reviews: run.reviews?.map(row => ({
      verdict: pick(row.verdict, ['approved', 'changes-requested']), attempt: number(row.attempt),
      candidate: digest(row.candidate), findings: row.findings?.map(digest) ?? null,
    })) ?? null,
  }
}

function markdown({ experiment, actions, config, runs, compared, api }, item, tests) {
  const show = value => value ?? 'sin dato'
  const result = value => value === true ? 'pasa' : value === false ? 'falla' : 'sin dato'
  const real = config.provider === 'groq'
  const claude = config.provider === 'claude'
  const mode = real ? 'Groq · piloto solicitado · ' + model :
    api ? 'Groq · simulación sin inferencia · ' + config.scenario :
    config.provider === 'fixture' ? 'Simulación del proveedor sin modelo · ' + config.scenario :
    claude ? 'Claude Code · ejecución local con suscripción · solo texto' :
      'Proveedor real solicitado · Codex · ' + config.model + ' · solo texto'
  const rows = [
    '# Laboratorio de Crew · ' + item.id, '', item.summary, '', '**' + mode + '**', '',
    'Experimento `' + experiment + '`' + (actions ? ' · GitHub Actions ' + actions.run + ', intento ' + actions.attempt : ''),
    '', '## Requerimiento y aceptación', '',
    ...Object.values(item.acceptance).map(label => '- ' + label), '',
    '## Configuración común', '',
    '- Semilla `' + config.seed + '`', '- Harness SHA-256 `' + config.harness + '`',
    '- Node ' + show(config.node) + ' · Git ' + show(config.git) + (config.version ? ' · ' + config.version : ''),
    '- Memoria ' + config.memory.mode + (config.memory.digest ? ' · ' + config.memory.digest : ''),
    '- Caso y controles SHA-256 `' + config.rubric + '`',
    ...(claude ? [
      '- Plan y worker · Sonnet · revisión · Opus.',
      ...runs.flatMap(run => run.attempts.map(attempt => '- Modelo informado · ' + run.arm + ' · ' + attempt.role + ' · ' + show(attempt.provider?.model))),
      '- El costo USD informado por Claude CLI es una estimación de uso de suscripción, no un importe facturado.',
    ] : []),
    ...(api ? [
      '- Modelo fijado `' + config.model + '` · hasta 7 solicitudes con prueba inicial · intervalo real mínimo de 61 s.',
      '- Prueba inicial ' + show(api[0]?.outcome) + ' · operaciones reservadas ' + api.length +
        ' · último resultado ' + show(api.at(-1)?.outcome) + '.',
      ...(config.reservationTokens ? ['- Reserva máxima del par con prueba inicial · ' + config.reservationTokens + ' tokens.'] : []),
      ...api.filter(row => row.dispatch === 'pre-dispatch').map(row =>
        '- ' + row.arm + ' · ' + row.stage + ' · size-limit antes del envío · ' + row.inputBytes + '/' + row.limitBytes + ' bytes.'),
      ...runs.map(run => '- ' + run.arm + ' · espera por cuota (ms) ' + show(run.quotaWaitMs) +
        ' · tiempo sin esa pausa (ms) ' + show(run.withoutQuotaWaitMs) + ' · red y proveedor (ms) ' + show(run.networkMs) + '.'),
      real ? '- El operador declaró Free y cuota disponible. Los tokens no acreditan el importe facturado.' :
        '- Respuestas programadas. No se consultó a Groq.',
      '- Costos de inferencia, cómputo y almacenamiento de Actions sin comprobantes.',
      '- Commit del laboratorio ' + show(config.harnessCommit) + '. Un checkout con cambios sólo se identifica por la huella del harness.',
      ...runs.filter(run => run.scopeProbe).map(run => '- Control de alcance de ' + run.arm +
        ' · temporal renombrado ' + (run.scopeProbe.temporaryBlocked ? 'bloqueado' : 'permitido') +
        ' · archivo persistente ' + (run.scopeProbe.persistentBlocked ? 'bloqueado' : 'permitido') + '.'),
    ] : []),
    '- Por lado, hasta ' + config.maxAttempts + (config.maxAttempts === 1 ? ' intento, ' : ' intentos, ') +
      config.maxCalls + ' llamadas y ' + config.timeoutSeconds + ' s de Factory.',
    '', '## Base y candidata', '',
    ...(runs[0].engine && runs[0].engine === runs[1].engine
      ? ['Las dos revisiones contienen el mismo código en bin y src. Este par sirve de control.', ''] : []),
    '| Lado | Par | Commit de Crew | Fase | Aceptación | Motivo | Tiempo total (ms) | Reintentos | Duplicados |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...runs.map(r => '| ' + [r.arm, r.repeat, '`' + r.commit + '`', show(r.phase), result(r.accepted),
      show(r.reason), show(r.elapsedMs), show(r.retries), show(r.duplicates)].join(' | ') + ' |'),
    '', '| Lado | Par | Intervenciones | Evitables | Rescates | Tokens de entrada | En caché | Salida | ' + (claude ? 'Estimación USD' : 'USD') + ' |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...runs.map(r => '| ' + [r.arm, r.repeat, r.interventions, r.avoidable, r.rescues, r.input,
      r.cached, r.output, r.usd].map(show).join(' | ') + ' |'), '',
    compared ? 'Aceptadas, base → candidata ' + ['baseline', 'candidate'].map(arm => {
      const side = runs.filter(run => run.arm === arm)
      return side.filter(run => run.accepted).length + '/' + side.length
    }).join(' → ') : 'Comparación incompleta. No relances una tarea incierta.',
    '', '## Pruebas por ejecución', '',
    ...tests.map((test, i) => '- ' + runs[i].arm + ' `' + test.runId + '` · suite visible ' + result(test.visible) +
      ' · ' + Object.entries(test.external).map(([key, value]) => key + ' ' + result(value)).join(' · ') +
      (test.inputFailure ? ' · Primer desvío en invalid-input · ' + explanation(test.inputFailure) : '')),
    '', '## Evidencia y límites', '',
    '`receipts.json` contiene los intentos y la revisión de cada candidato. `test-results.json` contiene las pruebas del servicio y los controles externos de este par. Las suites generales de CI se informan por separado.',
    '', 'Sin dato significa que falta observación. Un veredicto favorable no garantiza aceptación. Esta muestra no demuestra un ahorro de intervenciones ni evalúa el handoff del panel, un PR real o un merge.', '',
  ]
  return rows.join('\n')
}

export function exportEvidence(report, directory) {
  const { config, experiment } = report
  const [item] = loadCases(join(here, 'cases'), [config.case])
  const provider = pick(config.provider, ['codex', 'claude', 'fixture', 'chat-fixture', 'groq'])
  if (!provider || config.seed !== item.base || config.criteria !== fingerprint(item.task.criteria) ||
      config.rubric !== rubric(item)) {
    throw new UsageError('El caso local no corresponde a este informe')
  }
  const runs = report.runs.map(run => receipt(run, provider))
  const chat = provider === 'chat-fixture' || provider === 'groq'
  const limits = recordedLimits(config)
  const recovery = config.exercise === 'recovery'
  const rehearsal = config.exercise === 'claude-learning'
  const learning = rehearsal || config.exercise === 'learning'
  const study = learning ? registration() : null
  if (learning && ((!rehearsal && (!chat || !Array.isArray(report.api))) || !report.learning || report.comparison ||
      fingerprint(learningResult(report)) !== fingerprint(report.learning))) throw new UsageError('Par de aprendizaje incompatible')
  const reservation = recovery ? recoveryTokens : reservationTokens
  const arms = recovery ? [revisions.candidate] : learning ? [revisions.candidate, revisions.candidate] : Object.values(revisions)
  if (recovery && (!chat || config.control !== controlHash || config.reservationTokens !== reservation ||
      !report.recovery || report.comparison)) throw new UsageError('Recuperación incompatible')
  if (chat && (config.model !== model || config.memory.mode !== (learning ? 'learning' : 'off') ||
      fingerprint(config.limits) !== fingerprint(limits) ||
      runs.length !== arms.length || runs.some((run, i) => run.commit !== arms[i]) ||
      !Array.isArray(report.api))) throw new UsageError('Comparación de Groq incompatible')
  const { LAB_HEAD, LAB_BASE, LAB_TRUSTED_SHA, LAB_MODE, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = process.env
  let actions = null
  if (chat && config.run && /^[1-9]\d*$/.test(config.run) && /^[1-9]\d*$/.test(config.actionAttempt)) {
    actions = { run: config.run, attempt: config.actionAttempt }
  }
  if ((LAB_TRUSTED_SHA || LAB_MODE) && (!chat || !actions || actions.run !== GITHUB_RUN_ID ||
      actions.attempt !== GITHUB_RUN_ATTEMPT || config.harnessCommit !== LAB_TRUSTED_SHA ||
      LAB_MODE !== (provider === 'groq' ? 'groq' : 'offline') ||
      (process.env.LAB_EXERCISE ?? 'pair') !== (config.exercise ?? 'pair') ||
      (learning && learningPair(process.env) !== config.memory.pair))) {
    throw new UsageError('El informe de Groq no corresponde a este workflow')
  }
  if (LAB_HEAD || LAB_BASE) {
    if (rehearsal || !/^\d+$/.test(GITHUB_RUN_ID) || !/^\d+$/.test(GITHUB_RUN_ATTEMPT) || provider !== 'fixture' ||
        config.scenario !== 'reference' || runs.length !== 2 || runs[0].commit !== LAB_BASE || runs[1].commit !== LAB_HEAD) {
      throw new UsageError('El par no corresponde al evento de GitHub Actions')
    }
    actions = { run: GITHUB_RUN_ID, attempt: GITHUB_RUN_ATTEMPT }
  }
  const identity = { experiment: id(experiment), actions, case: item.id, seed: item.base }
  const tests = report.runs.map((run, i) => ({
    runId: runs[i].runId, commit: runs[i].commit, through: runs[i].through, visible: flag(run.visible),
    ...(learning && { condition: runs[i].condition, candidate: runs[i].candidate,
      holdouts: Object.fromEntries(study.ids.map(key => [key, flag(run.holdouts?.[key])])) }),
    ...(recovery && { candidate: runs[i].candidate, initial: run.initial ? {
      candidate: runs[i].initial.candidate, visible: flag(run.initial.visible),
      external: Object.fromEntries(Object.keys(item.acceptance).map(key => [key, flag(run.initial.checks?.[key])])),
      inputFailure: run.initial.inputFailure?.step === 6 && run.initial.inputFailure.kind === 'status'
        ? { step: 6, kind: 'status' } : null,
    } : null }),
    external: Object.fromEntries(Object.keys(item.acceptance).map(key => [key, flag(run.checks?.[key])])),
    inputFailure: inputFailure(item.id, run),
  }))
  const evidence = { ...identity, config: {
    seed: item.base, harness: digest(config.harness), task: digest(config.task), criteria: digest(config.criteria),
    rubric: digest(config.rubric),
    provider, scenario: pick(config.scenario, ['reference', 'repair', 'false-positive', 'invalid-input', 'oversized-review',
      'recovery', 'still-invalid', 'bad-check', 'review-blocked', 'holdout-miss']),
    node: /^v\d+\.\d+\.\d+$/.test(config.node) ? config.node : null,
    git: /^git version \d+\.\d+\.\d+$/.test(config.git) ? config.git.slice(12) : null,
    version: /^codex-cli \d+\.\d+\.\d+(?:-alpha\.\d+)?$/.test(config.version) ||
      (provider === 'claude' && claudeVersion(config.version)) ? config.version : null,
    model: pick(config.model, provider === 'claude' ? ['sonnet'] : ['gpt-6.2-sol', model]),
    ...(provider === 'claude' && { models: {
      plan: pick(config.models?.plan, ['sonnet']), worker: pick(config.models?.worker, ['sonnet']),
      review: pick(config.models?.review, ['opus']),
    } }), binary: digest(config.binary),
    ...(chat && { harnessCommit: digest(config.harnessCommit), limits, image: digest(config.image.id.slice(7)),
      reservationTokens: config.reservationTokens === reservation ? reservation : null,
      resourceLimits: flag(config.image.resources), freeDeclared: provider === 'groq' ? true : null,
      billingReceipt: null, actionsCostUsd: null }),
    ...(rehearsal ? { exercise: 'claude-learning' } : learning && { capacityDeclaredAt: date(config.capacityDeclaredAt) }),
    memory: rehearsal ? claudeMemory(config.memory.pair) : learning ? studyMemory(config.memory.pair) :
      { mode: pick(config.memory.mode, ['approved', 'off']), digest: digest(config.memory.digest) },
    maxAttempts: number(config.maxAttempts), maxCalls: number(config.maxCalls), timeoutSeconds: number(config.timeoutSeconds),
  }, runs, compared: learning ? report.learning.complete : Boolean(report.comparison), ...(chat && { api: report.api.map(operation) }),
  ...(learning && { learning: { ...learningResult(report), settings: rehearsal ? claudeSettings : study.settings, order: study.order,
    requirement: study.requirement, reviewAfter: study.reviewAfter, scope: study.scope } }),
  ...(recovery && { recovery: { complete: report.recovery.complete === true, control: controlHash,
    stages: ['plan', 'controlled-input', 'independent-rejection', 'correction', 'review'] } }) }
  mkdirSync(directory, { mode: 0o700 })
  save(join(directory, 'receipts.json'), evidence)
  const results = { ...identity, visibleChecks: item.task.checks, tests }
  save(join(directory, 'test-results.json'), results)
  writeFileSync(join(directory, 'report.html'), html(evidence, results, item), { flag: 'wx', mode: 0o600 })
  const render = recovery ? recoveryMarkdown : learning ? learningMarkdown : markdown
  writeFileSync(join(directory, 'report.md'), render(evidence, item, tests), { flag: 'wx', mode: 0o600 })
}

function learningMarkdown({ config, runs, learning, actions, api }, item, tests) {
  const show = value => value ?? 'sin dato'
  const rehearsal = config.exercise === 'claude-learning'
  const score = data => Object.values(data).includes(null) ? 'sin dato' :
    Object.values(data).filter(Boolean).length + '/' + Object.keys(data).length
  return [
    '# Factory · Memoria del plan · par ' + config.memory.pair + ' · ' + config.memory.order, '',
    item.request, '', rehearsal ? 'Claude Code · ensayo sin inferencia · respuestas programadas' :
      config.provider === 'groq' ? 'Groq · piloto solicitado' : 'Simulación sin inferencia · respuestas programadas',
    '', 'Mismo motor, semilla limpia y controles externos. Solo varía la lección del plan. Una pareja no demuestra aprendizaje ni ahorro.',
    '', '| Memoria | Resultado | Original | Variantes | Correcciones | Duplicados | Operador en Factory | Intervenciones | Evitables |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...runs.map((r, i) => '| ' + [r.condition, r.reason, score(tests[i].external), score(tests[i].holdouts),
      r.retries, r.duplicates, r.operatorEvents, r.interventions, r.avoidable].map(show).join(' | ') + ' |'),
    '', '| Memoria | Total ms | Espera ms | Sin espera ms | Entrada | Salida | USD |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...runs.map(r => '| ' + [r.condition, r.elapsedMs, r.quotaWaitMs, r.withoutQuotaWaitMs, r.input, r.output, r.usd]
      .map(show).join(' | ') + ' |'),
    '', '- Señal ' + learning.signal + ' · se requieren cuatro pares reales alternados y verificación independiente.',
    '- Meta de 30 % menos intervenciones evitables por entrega aceptada, sin pérdida de calidad ni duplicados.',
    '- Motor ' + runs[0].commit + ' · semilla ' + config.seed,
    (rehearsal ? '- Protocolo offline ' : '- Registro previo ') + config.memory.registration + ' · lección ' + config.memory.digest,
    '- Variantes ' + config.memory.holdouts + ' · solo se publican identificadores y resultados.',
    ...(rehearsal ? [
      '- Configuración prevista de Claude Code · Sonnet medio en plan e implementación, Opus alto en revisión. Sin escalado.',
      '- Tres turnos y 180 s por lado. Falta validar autorización, aislamiento y uso incluido antes de la prueba real.',
    ] : [
      '- Actions ' + show(actions?.run) + ' · intento ' + show(actions?.attempt) + ' · laboratorio ' + show(config.harnessCommit),
      '- Modelo fijado ' + config.model + ' · hasta siete operaciones y ' + config.reservationTokens + ' tokens. Prueba inicial ' + show(api[0]?.total) + ' tokens.',
    ]),
    '- Inferencia y Actions sin comprobantes de importe. El uso simulado no representa consumo del modelo.',
    ...runs.map(r => '- ' + r.condition + ' · ' + r.runId + ' · ' + show(r.through)), '',
  ].join('\n')
}

function recoveryMarkdown({ config, runs: [run], recovery, actions, api }, item, [test]) {
  const show = value => value ?? 'sin dato'
  const result = !recovery.complete ? 'incompleta' : run.accepted ? 'aceptación final 7/7' : 'sin aceptación'
  const tokens = api.length && api.every(x => x.total !== null) ? api.reduce((s, x) => s + x.total, 0) : null
  return [
    '# Factory · una corrección · ' + result, '', item.request, '',
    config.provider === 'groq' ? 'Groq · piloto solicitado' : 'Simulación sin inferencia · respuestas programadas',
    '', 'Un solo brazo, memoria apagada. El primer candidato se preparó con un defecto conocido.',
    'El control externo pide cambios durante la revisión. Solo se permite corregir service.mjs una vez.',
    '', '- Rechazo inicial ' + (test.initial ? '6/7 · invalid-input' : 'sin confirmar') +
      ' · resultado final ' + show(run.reason),
    '- Run ' + show(run.runId) + ' · Actions ' + show(actions?.run) + ' · intento ' + show(actions?.attempt),
    '- Motor ' + run.commit + ' · semilla ' + config.seed + ' · laboratorio ' + show(config.harnessCommit),
    '- Modelo solicitado ' + config.model + ' · máximo 4 llamadas y ' + config.reservationTokens + ' tokens',
    '- Operaciones registradas ' + api.length + ' · tokens observados con prueba inicial ' + show(tokens),
    '- Tiempo (ms) ' + show(run.elapsedMs) + ' · espera por cuota (ms) ' + show(run.quotaWaitMs) +
      ' · sin esa espera (ms) ' + show(run.withoutQuotaWaitMs),
    '- Correcciones ' + show(run.retries) + ' · duplicados ' + show(run.duplicates) +
      ' · eventos del operador en Factory ' + show(run.operatorEvents),
    '- Intervenciones en todos los canales ' + show(run.interventions) + ' · costos de inferencia y Actions sin dato.',
    '', 'Un caso controlado no identifica el defecto del piloto histórico ni demuestra aprendizaje o ahorro.', '',
  ].join('\n')
}
