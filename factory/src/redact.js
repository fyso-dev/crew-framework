// Best-effort credential masking for the output that Crew shows or records.
// It reduces accidental exposure; it is not a guarantee.
export const hidden = '[oculto]'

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

// Terminal output as text: no colors or control characters.
export const plainOutput = output => String(output).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r\n?/g, '\n')
  .replace(/[\p{Cc}\p{Cf}]/gu, character => /[\n\t]/.test(character) ? character : '')

// For output that may have been cut: an END marker left without its BEGIN closes a key that started before the cut.
export const redactOutput = output => redact(output).replace(/^[\s\S]*-----END [A-Z ]*PRIVATE KEY-----/, hidden)

export function redact(value) {
  let text = String(value)
  for (const [pattern, replacement] of patterns) text = text.replace(pattern, replacement)
  return text.replace(assignment, (match, name, separator, secret) =>
    /^(?:\d+|true|false|null|undefined|\[oculto\]?.*)$/i.test(secret) ? match : name + separator + hidden)
}
