// Best-effort credential masking for everything the viewer displays.
// It reduces accidental exposure; it is not a guarantee, so the view stays private.
import { hidden, redact } from '../factory/src/redact.js'

export { redact }

const scanLimit = 24000
const sensitiveName = /pass(?:word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|cookie|credential/i
const sensitiveSource = /(?:^|[\/\s"'=:])(?:\.env(?:\.[\w-]+)?|\.npmrc|\.netrc|\.pgpass|id_rsa|id_ed25519|[\w.-]+\.(?:pem|p12|pfx|jks)|\.aws\/credentials|(?:credentials|secrets?|auth)\.(?:json|ya?ml|toml|txt|env|properties)|Openbravo\.properties|gradle\.properties)(?![\w-])|\bprintenv\b|\bsecurity\s+find-/i

/** Redacts first and truncates afterwards, keeping the start and the end. */
export function bounded(value, max) {
  const full = String(value ?? '')
  const clean = redact(full.length > scanLimit * 2
    ? full.slice(0, scanLimit) + '\n…\n' + full.slice(full.indexOf('\n', full.length - scanLimit) + 1 || full.length)
    : full)
  if (clean.length <= max && full.length <= scanLimit * 2) return clean
  const tail = Math.floor(max / 3)
  const omitted = Math.max(0, full.length - max)
  return `${clean.slice(0, max - tail)}\n… [recortado: ~${omitted} caracteres más] …\n${clean.slice(-tail)}`
}

export const readsSecrets = input => sensitiveSource.test(typeof input === 'string' ? input : JSON.stringify(input) ?? '')

function scrub(value, depth = 0) {
  if (typeof value === 'string') return value.length > 4000 ? value.slice(0, 4000) + '…' : value
  if (!value || typeof value !== 'object') return value
  if (depth > 4) return '…'
  if (Array.isArray(value)) return value.slice(0, 40).map(item => scrub(item, depth + 1))
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) =>
    [key, sensitiveName.test(key) && typeof item !== 'number' && typeof item !== 'boolean' ? hidden : scrub(item, depth + 1)]))
}

/** Title and evidence for a tool input, which may be an object or a string. */
export function describeInput(input) {
  let data = input
  if (typeof input === 'string') { try { data = JSON.parse(input) } catch { /* Plain text input. */ } }
  const isObject = data && typeof data === 'object'
  const headline = isObject
    ? data.description ?? data.file_path ?? data.pattern ?? data.cmd ?? data.command ?? data.query ?? data.url ?? ''
    : data ?? ''
  const body = isObject ? JSON.stringify(scrub(data), null, 2) : data ?? ''
  return {
    title: redact(String(headline).slice(0, 1000)).split('\n', 1)[0].slice(0, 140),
    input: bounded(body, 900),
  }
}

export const hiddenOutput = 'Resultado oculto: la llamada lee un archivo o entorno con credenciales.'
