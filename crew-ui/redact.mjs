// Best-effort credential masking for everything the viewer displays.
// It reduces accidental exposure; it is not a guarantee, so the view stays private.
const hidden = '[oculto]'
const scanLimit = 24000
const sensitiveName = /pass(?:word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|cookie|credential/i
const sensitiveSource = /(?:^|[\/\s"'=:])(?:\.env(?:\.[\w-]+)?|\.npmrc|\.netrc|\.pgpass|id_rsa|id_ed25519|[\w.-]+\.(?:pem|p12|pfx|jks)|\.aws\/credentials|(?:credentials|secrets?|auth)\.(?:json|ya?ml|toml|txt|env|properties)|Openbravo\.properties|gradle\.properties)(?![\w-])|\bprintenv\b|\bsecurity\s+find-/i

const assignment = /([\w.-]{0,60}(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|authorization|cookie|credential)[\w.-]{0,60})((?:\\?["'])?[ \t]{0,8}[:=][ \t]{0,8})(\\"[^"\\\r\n]*\\"|"(?:[^"\\\r\n]|\\.)*"|'[^'\r\n]*'|[^\s,;&"'\\}]+)/gi

const patterns = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, hidden],
  [/\b((?:proxy-)?authorization|set-cookie|cookie|x-api-key)([ \t]*:[ \t]*)[^\r\n"']+/gi, `$1$2${hidden}`],
  [/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+\/=-]{8,}/g, `$1 ${hidden}`],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, hidden],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|xox[abposr]-[A-Za-z0-9-]{10,}|ATATT[A-Za-z0-9_=-]{20,}|npm_[A-Za-z0-9]{30,}|etgo_[A-Za-z0-9_-]{16,})/g, hidden],
  [/(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^\s\/:@"']{0,200}:[^\s\/@"']{1,400}@/gi, `$1${hidden}@`],
  [/((?:^|\s)(?:-u|--user)[ \t=]+["']?[^\s:"']{1,100}:)[^\s"']+/g, `$1${hidden}`],
  [/((?:^|\s)--(?:password|token|secret|api-key|client-secret)[ \t]+)(?!-)[^\s]+/gi, `$1${hidden}`],
  [/(127\.0\.0\.1:\d+\/)[a-f0-9]{36}/g, `$1${hidden}`],
]

export function redact(value) {
  let text = String(value)
  for (const [pattern, replacement] of patterns) text = text.replace(pattern, replacement)
  return text.replace(assignment, (match, name, separator, secret) =>
    /^(?:\d+|true|false|null|undefined|\[oculto\]?.*)$/i.test(secret) ? match : name + separator + hidden)
}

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
