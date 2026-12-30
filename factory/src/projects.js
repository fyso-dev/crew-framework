import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { git, pushOrigin } from './github.js'
import { ProjectBaseError, syncProjectBase } from './git.js'
import { validateInbox } from './inbox.js'
import { pollInbox, runInboxPass } from './intake.js'

function valid(condition, message) {
  if (!condition) throw new Error('Proyectos: ' + message)
}

export function rejectGitOverrides() {
  const routing = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']
  valid(!routing.some(key => process.env[key]), 'quitá las variables que redirigen el checkout o el almacén de Git.')
}

function locate(path) {
  let root
  try {
    root = realpathSync(path)
    const top = git(root, ['rev-parse', '--show-toplevel'])
    if (realpathSync(top) !== root) return { error: 'La ruta debe ser la raíz del checkout Git.' }
    const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    return { root, common: realpathSync(common) }
  } catch (error) {
    if (!root && error.code === 'ENOENT') return { error: 'El checkout no existe.' }
    return { error: 'No se pudo abrir el checkout Git.' }
  }
}

export function readProjects(path) {
  rejectGitOverrides()
  let config
  try {
    config = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error('Proyectos: no se pudo leer el JSON de configuración.')
  }
  valid(Array.isArray(config?.projects) && config.projects.length, 'se requiere una lista de proyectos.')
  const names = new Set()
  const paths = new Set()
  const repos = new Set()
  return config.projects.map(entry => {
    const { name, root: path, inbox } = entry ?? {}
    valid(typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) &&
      !names.has(name), 'nombre inválido o repetido.')
    names.add(name)
    valid(typeof path === 'string' && isAbsolute(path) && !path.includes('\0'),
      name + ': se requiere una ruta absoluta.')
    const normalized = join(path)
    valid(!paths.has(normalized), name + ': ruta repetida.')
    paths.add(normalized)

    let policy
    try {
      policy = validateInbox(inbox)
    } catch {
      throw new Error('Proyectos: ' + name + ': fuente o política de inbox inválida.')
    }
    const delivery = policy.delivery
    const repository = (delivery?.repository ??
      (['github', 'github-project'].includes(inbox.source.type) ? inbox.source.repository : null))?.toLowerCase() ?? null
    const project = { name, path, inbox, delivery, repository, branch: delivery?.base ?? 'main' }
    const located = locate(path)
    if (located.error) return { ...project, error: located.error }
    valid(!repos.has(located.common), name + ': comparte el directorio Git común con otro proyecto.')
    repos.add(located.common)
    if (delivery) {
      try {
        pushOrigin(located.root, delivery.repository)
      } catch {
        throw new Error('Proyectos: ' + name + ': el origin de push no coincide con el repositorio de entrega.')
      }
    }
    return { ...project, ...located, directory: join(located.common, 'crew-runs') }
  })
}

export async function runProjectsInbox(projects, agent, once) {
  return pollInbox(async signal => {
    let failed = false
    for (const project of projects) {
      await nextTurn()
      if (signal.aborted) break
      const { name, path, root, common, directory, inbox, delivery, branch } = project
      try {
        if (project.error) throw new ProjectBaseError(project.error)
        const current = locate(path)
        if (current.root !== root || current.common !== common) {
          throw new ProjectBaseError('Cambió el checkout configurado. Reiniciá el inbox.')
        }
        if (delivery) {
          try {
            pushOrigin(root, delivery.repository)
          } catch {
            throw new ProjectBaseError('El origin de push no coincide con el repositorio de entrega.')
          }
        }
        const base = await syncProjectBase(root, branch, signal)
        console.log('Proyecto ' + name)
        if (await runInboxPass({ root, directory, agent }, inbox, signal, base)) {
          throw new ProjectBaseError('Una ejecución de la pasada terminó con un fallo o una pausa.')
        }
      } catch (error) {
        if (signal.aborted) break
        failed = true
        const message = error instanceof ProjectBaseError ? error.message : 'Falló la pasada del inbox.'
        console.error(name + ': ' + message)
      }
    }
    return failed ? 1 : 0
  }, once)
}
