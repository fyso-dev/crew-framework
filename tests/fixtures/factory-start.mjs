// A process that starts a flow for a task as soon as the agent slot lets it, and prints when it was accepted.
import {setTimeout as delay} from 'node:timers/promises'

import {joinDagu} from './dagu.mjs'
import {startFlow} from '../../crew-ui/flows.mjs'

const [workspace,state,bridge,task,prompt] = process.argv.slice(2)
joinDagu(bridge)
let refused = 0
for (;;) {
  try {
    await startFlow({workspace,state,flow:'delivery',task,prompt,alone:true})
    break
  } catch (error) {
    // Another flow works, or another process holds a claim for a moment.
    if (error.code !== 'busy' && error.message !== 'Task ownership busy') throw error
    if (!refused++) process.stdout.write('refused\n')
    await delay(100)
  }
}
process.stdout.write(JSON.stringify({accepted:Date.now(),refused}) + '\n')
