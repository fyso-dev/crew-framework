// Validation of an existing pull request. The policy part is trusted
// configuration; the source part is what Crew read and pinned at start.

const maxCriteria = 12
const maxTitle = 256
const policyFields = ['repository', 'push', 'commitTitle', 'criteria']

function fail(message) {
  throw new Error('pullRequest: ' + message)
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isLine = value => typeof value === 'string' && !!value.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)

export function validatePullRequestPolicy(value) {
  if (!isRecord(value)) fail('debe ser un objeto')
  const unknown = Object.keys(value).filter(key => !policyFields.includes(key))
  if (unknown.length) fail('campos desconocidos: ' + unknown.join(', '))
  const { repository, push = false, commitTitle, criteria } = value
  if (typeof repository !== 'string' || /\s/.test(repository) ||
      !/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/[a-z\d_.-]{1,100}$/i.test(repository) ||
      ['/..', '/.'].some(suffix => repository.endsWith(suffix))) {
    fail('repository debe ser propietario/repo')
  }
  if (typeof push !== 'boolean') fail('push debe ser booleano')
  if (commitTitle === undefined) {
    if (push) fail('commitTitle es obligatorio con push: true')
  } else if (!isLine(commitTitle) || commitTitle.length > maxTitle) {
    fail('commitTitle debe ser una línea de hasta ' + maxTitle + ' caracteres')
  }
  if (!Array.isArray(criteria) || !criteria.length || criteria.length > maxCriteria ||
      !Array.from(criteria).every(criterion => typeof criterion === 'string' && criterion.trim())) {
    fail('criteria debe tener entre 1 y ' + maxCriteria + ' criterios no vacíos')
  }
  return {
    repository, push, ...(commitTitle !== undefined && { commitTitle }),
    criteria: criteria.map(criterion => criterion.trim()),
  }
}

const objectId = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const sourceFields = ['number', 'url', 'branch', 'base', 'head', 'mergeBase', 'files']

// The contract of a run: the policy plus the exact pull request that Crew read.
export function validatePullRequest(value) {
  if (!isRecord(value)) fail('debe ser un objeto')
  const { source, ...policy } = value
  const resolved = validatePullRequestPolicy(policy)
  if (!isRecord(source) || Object.keys(source).some(key => !sourceFields.includes(key)) ||
      !Number.isSafeInteger(source.number) || source.number < 1 ||
      source.url !== 'https://github.com/' + resolved.repository.toLowerCase() + '/pull/' + source.number ||
      !isLine(source.branch) || !isLine(source.base) || source.branch === source.base ||
      !objectId(source.head) || !objectId(source.mergeBase) ||
      !Array.isArray(source.files) || !source.files.length ||
      !Array.from(source.files).every(file => typeof file === 'string' && file && !file.includes('\0'))) {
    fail('falta el PR fijado por Crew o no coincide con la política')
  }
  return { ...resolved, source: Object.fromEntries(sourceFields.map(key => [key, source[key]])) }
}
