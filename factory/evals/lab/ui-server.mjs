// A separate lifetime lets the dashboard keep serving the report after the CLI returns its result.
import { join } from 'node:path'
import { startUi } from '../../../crew-ui/server.mjs'

let feed
let server
let opened = false
const observation = {
  name: 'Learning Lab',
  read() {
    if (!opened && process.connected) {
      opened = true
      process.send('opened')
    }
    return feed
  },
}

process.on('message', async update => {
  feed = update.feed
  if (update.report) observation.report = update.report
  if (feed.finished && process.connected) process.send('finished')
  if (server) return
  try {
    server = await startUi(join(process.cwd(), 'progress.jsonl'), { observation })
    process.send(server.address().port)
  } catch {
    process.exitCode = 1
    process.disconnect()
  }
})

process.once('disconnect', () => {
  if (!server) return
  if (!feed.finished) {
    // A disconnected producer cannot attest to any more progress.
    server.close()
    return
  }
  setTimeout(() => server.close(), 30 * 60_000).unref()
})
