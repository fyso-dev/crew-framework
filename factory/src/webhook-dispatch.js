// One native inbox pass per explicit webhook mapping, in an isolated child so slow GitHub reads and
// agent work never delay the webhook HTTP listener. No delivery body or webhook secret is sent here.
import { pathToFileURL } from 'node:url'
import { runInboxPass } from './intake.js'
import { codex } from './codex.js'
import { claude } from './claude.js'
import { openCodeGo } from './opencode-go.js'
import { verifyWebhookProject, webhookConfig } from './webhook.js'

const agents = {codex,claude,'opencode-go':openCodeGo}

export async function dispatchWebhookInbox({root,directory,config,number} = {},signal,pass = runInboxPass) {
  try {
    config = webhookConfig(config)
    if (signal.aborted || config.mode !== 'inbox' || !Number.isSafeInteger(number) || number < 1) return 1
    verifyWebhookProject(root,config)
    const failed = await pass({root,directory,agent:input => agents[input.task.provider](input)},
      config.inbox,signal,undefined,{issueNumber:number})
    return signal.aborted || failed === true ? 1 : 0
  } catch { return 1 }
}

// Only the forked entry point registers process listeners. Importing the helper does not launch work.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = new AbortController()
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,() => stop.abort())
  process.once('message',async input => {
    process.exitCode = await dispatchWebhookInbox(input,stop.signal)
    if (process.connected) process.disconnect()
  })
}
