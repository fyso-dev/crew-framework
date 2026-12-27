// Public diagnostics are rebuilt from this list. No Git stderr, filenames,
// private paths, command output or details from an exception cross the API.
import {revision} from './audit-context.mjs'

export const cooldownMs = 10*60*1000
// A Git revision only identifies the versioned inputs. Private inputs are
// local observations and never acquire the revision's provenance.
export const provenance = layout => ({
  source:'git',configuration:layout === 'separate' ? 'private' : 'git',receipts:'private',
})
const unsupported = {
  'unsupported-state':'Falta el estado de Crew en la ubicación seleccionada.',
  'binding-required':'Falta verificar el vínculo entre el código, el estado privado y la revisión.',
  'different-head':'El commit de la copia no coincide con el fijado para el estado privado.',
  'ambiguous-state':'La copia separada también contiene estado de Crew. No se combinaron las dos fuentes.',
  'git-directory-required':'Se necesita un clon regular con su propio directorio Git.',
  'linked-worktree':'El archivo de enlace de Git no se sigue. Usa un clon regular de la misma revisión.',
  'unsupported-git-layout':'Esta disposición de Git requiere verificación manual.',
  'unsupported-entry':'El snapshot incluye una entrada de Git no compatible.',
  'unversioned-configuration':'Hay instrucciones, roles o configuración locales fuera de la revisión.',
  'unsafe-path':'No se pudo verificar una ruta del snapshot sin seguir enlaces.',
  'unsafe-state':'El estado privado no permite una lectura o escritura segura.',
  'invalid-project':'No se pudo validar la configuración del proyecto.',
  'framework-mismatch':'La versión de Crew difiere de la fijada por el proyecto.',
  'limit':'Se excedió el límite de archivos, tamaño o tiempo.',
}
const unavailable = {
  'source-unavailable':'La copia de código vinculada no está disponible.',
  'git-unavailable':'Git no está disponible para comprobar la revisión.',
  'no-head':'No se pudo identificar un commit.',
  'changed':'La copia cambió durante la lectura.',
  'private-changed':'El estado privado cambió durante la lectura.',
  'unavailable':'No se pudo completar la auditoría.',
  'invalid-record':'No se pudo verificar el registro privado.',
  'clock-skew':'Las fechas guardadas no permiten establecer el orden de las observaciones.',
  'not-recorded':'No se pudo guardar el intento de forma segura.',
}

export const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value
export const expired = (at,now) => !validDate(at) || Date.parse(at) > now || now-Date.parse(at) >= cooldownMs

export function attempt(snapshot,checkedAt,now = Date.now()) {
  const sha = revision(snapshot?.sha) ? snapshot.sha : null
  const date = validDate(checkedAt) ? checkedAt : null
  const code = snapshot?.reason
  let state = 'unavailable', reason = 'unavailable', message = unavailable.unavailable
  if (date && Date.parse(date) > now) {
    reason = 'clock-skew'
    message = unavailable[reason]
  } else if (snapshot?.clean === true && sha && date && !code) {
    state = 'clean'
    reason = null
    message = 'Copia de código limpia al comprobarla.'
  } else if (code === 'dirty' && sha) {
    state = reason = 'dirty'
    message = 'Se detectaron cambios locales en el último intento.'
  } else if (typeof code === 'string' && Object.hasOwn(unsupported,code)) {
    state = 'unsupported'
    reason = code
    message = unsupported[reason]
  } else if (typeof code === 'string' && Object.hasOwn(unavailable,code)) {
    reason = code
    message = unavailable[reason]
  }
  return {checkedAt:date,sha,state,reason,message,expired:expired(date,now)}
}
