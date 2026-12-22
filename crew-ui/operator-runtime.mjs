// A turn can run without a browser. Read only this project's live controller,
// never the full event stream or a URL supplied by an operator tool call.
export async function operatorRuntime({project,env}) {
  const port = env.CREW_UI_PORT
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 || !/^[a-f0-9]{16}$/.test(project)) return null
  const origin = 'http://127.0.0.1:' + port
  const options = {headers:{'x-crew-request':'operator'},redirect:'error',signal:AbortSignal.timeout(1500)}
  try {
    let response = await fetch(origin+'/projects/'+project+'/operator-runtime', options)
    if (response.status === 404) {
      // The single-project server mounts the same handler at the root.
      await response.body?.cancel()
      response = await fetch(origin+'/operator-runtime', options)
    }
    if (!response.ok || !response.headers.get('x-crew-ui')) {
      await response.body?.cancel()
      return null
    }
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      if ((size += chunk.length) > 4096) return null
      chunks.push(chunk)
    }
    const data = JSON.parse(Buffer.concat(chunks))
    if (data?.project === project && typeof data.schedulerRunning === 'boolean')
      return {schedulerRunning:data.schedulerRunning,runnerVersion:data.runnerVersion}
  } catch { /* Server restarting or unavailable. The snapshot still has local evidence. */ }
  return null
}
