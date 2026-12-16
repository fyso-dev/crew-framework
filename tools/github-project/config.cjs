const fs = require('node:fs')
const path = require('node:path')
function config(root) {
  const file = path.join(root, '.crew', 'github-project.json')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  const {owner, number, projectId, completedStatus, statuses} = data
  if (typeof owner !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) ||
      !Number.isSafeInteger(number) || number < 1 || typeof projectId !== 'string' || !/^PVT_[\w-]+$/.test(projectId) ||
      !Array.isArray(statuses) || statuses.some(s => typeof s !== 'string' || !s.trim() || /[\r\n\0]/.test(s)) ||
      !statuses.includes(completedStatus)) throw Error('Invalid configuration: ' + file)
  return data
}
module.exports = config
if (require.main === module) {
  const {owner, number, projectId, completedStatus} = config(process.argv[2])
  console.log([owner, number, projectId, completedStatus].join('\n'))
}
