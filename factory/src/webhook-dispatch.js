// One native inbox pass per explicit webhook mapping, in an isolated child so slow GitHub reads and
// agent work never delay the webhook HTTP listener. No delivery body or webhook secret is sent here.
import { runInboxPass } from './intake.js'
import { codex } from './codex.js'
import { claude } from './claude.js'
import { verifyWebhookProject, webhookConfig } from './webhook.js'

const stop = new AbortController()
for (const signal of ['SIGINT','SIGTERM']) process.once(signal,() => stop.abort())
const agents = {codex,claude}
process.once('message',async ({root,directory,config,number} = {}) => {
  try {
    config = webhookConfig(config)
    if (config.mode !== 'inbox' || !Number.isSafeInteger(number) || number < 1) throw Error('Invalid dispatch')
    verifyWebhookProject(root,config)
    await runInboxPass({root,directory,agent:input => agents[input.task.provider](input)},
      config.inbox,stop.signal,undefined,{issueNumber:number})
    process.exitCode = stop.signal.aborted ? 1 : 0
  } catch { process.exitCode = 1 }
  finally { if (process.connected) process.disconnect() }
})
