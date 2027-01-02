// A scheduler as a process of its own. It reports what it launches on stdout, one JSON line each.
import {joinDagu} from './dagu.mjs'
import {createDispatcher, startScheduler} from '../../crew-ui/scheduler.mjs'

const [workspace,state,bridge] = process.argv.slice(2)
joinDagu(bridge)
const launch = createDispatcher({workspace,state,env:process.env})
startScheduler({state,workspace,intervalMs:200,now:() => Date.now() + 1000,retention:() => {},dispatch:async (job,wake) => {
  const result = await launch(job,wake)
  process.stdout.write(JSON.stringify({pid:result.pid}) + '\n')
  return result
}})
// The scheduler's timers do not keep a process alive.
setInterval(() => {},1000)
