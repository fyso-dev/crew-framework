import { discover } from './lifecycle.mjs'
const [, , workspace, ...args] = process.argv
const query = args.join(' ').trim()
const matches = await discover(workspace,query)
for (const role of matches) console.log(role.name + ' · ' + role.description + '\n' + role.path)
if (!matches.length) console.log('No matching role. Try a role name or English capability.')
