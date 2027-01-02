import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import { UsageError } from '../../lib/harness.mjs'

const require = createRequire(import.meta.url)
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const fail = message => { throw new UsageError(message) }

function localProject(url) {
  const page = URL.parse(url)
  if (page?.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(page.hostname) ||
      page.username || page.password || page.search || page.hash ||
      !/^\/(?:projects\/[a-f0-9]{16}\/)?$/.test(page.pathname)) {
    fail('Usá la URL local de un proyecto de Crew en la vista Sesiones.')
  }
  return page
}

function playwright(path) {
  if (path !== undefined && !isAbsolute(path)) fail('Indicá la ruta absoluta del paquete local de Playwright.')
  try {
    return require(path ?? 'playwright').chromium
  } catch {
    fail('Playwright no está disponible. Indicá la ruta del paquete local.')
  }
}

// Use a private browser context. Only the native composer creates the job.
// The route guard catches a change of destination between inspection and click.
export async function openOperator({ url, headless = false, playwrightPath, channel }) {
  const project = localProject(url)
  const endpoint = new URL('operator-job', project).href
  const updates = new URL('operator-updates', project).href
  const chromium = playwright(playwrightPath)
  const browser = await chromium.launch({ headless, channel }).catch(() => fail('No se pudo abrir Chromium con Playwright.'))
  const close = () => browser.close()
  try {
    // A fixed viewport clips Crew or leaves unused space when the user resizes Chrome.
    const context = await browser.newContext({ viewport: headless ? { width: 1440, height: 960 } : null, serviceWorkers: 'block' })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    let used = false
    let expected
    let sent
    const guard = route => {
      const request = route.request()
      const target = new URL(request.url())
      if (target.origin !== project.origin) return route.abort()
      if (target.href !== endpoint) return target.pathname.endsWith('/operator-job') ? route.abort() : route.continue()
      if (!expected || sent || request.method() !== 'POST' || request.frame() !== page.mainFrame() ||
          request.headers()['x-crew-request'] !== 'operator') return route.abort()
      let body
      try { body = request.postDataJSON() } catch { return route.abort() }
      if (body?.scope !== 'global' || body.text !== expected || Object.keys(body).length !== 2) return route.abort()
      sent = request
      return route.continue()
    }
    await context.route('**/*', guard)
    const [snapshot, navigation] = await Promise.all([
      page.waitForResponse(response => response.url() === updates && response.request().method() === 'GET'),
      page.goto(project.href, { waitUntil: 'domcontentloaded' }),
    ])
    const initial = snapshot.ok() && await snapshot.json()
    if (!navigation?.ok() || !initial?.reset || !Array.isArray(initial.jobs) || initial.jobs.length ||
        initial.thread?.details?.sessions !== 0 || initial.thread?.messages?.length || initial.thread?.pending) {
      fail('El laboratorio necesita un proyecto nuevo de Crew sin sesiones del operador.')
    }
    const root = page.locator('html[data-operator="1"]:not([data-observer])')
    const projectId = await root.getAttribute('data-project')
    if (!/^[a-f0-9]{16}$/.test(projectId) || (project.pathname !== '/' && project.pathname !== '/projects/' + projectId + '/')) {
      fail('La página de Crew no corresponde al proyecto solicitado.')
    }
    const form = root.locator('#operator-compose form:visible')
    const draft = form.getByRole('textbox', { name: 'Nuevo hilo para el operador global…', exact: true })
    const button = form.getByRole('button', { name: 'Enviar', exact: true })
    async function verifyEmpty() {
      await draft.waitFor({ state: 'visible' })
      if (page.url() !== project.href || context.pages().length !== 1 ||
          await draft.inputValue() || !await button.isVisible() ||
          await root.locator('#operator-to-global').getAttribute('aria-pressed') !== 'true' ||
          await root.locator('#operator-jobs > *, #sessions > a').count()) {
        fail('La vista de Sesiones debe mostrar un hilo global nuevo y vacío.')
      }
    }
    await verifyEmpty()
    async function submit(request) {
      if (used) fail('Este navegador ya intentó enviar el pedido. Revisá el hilo en Crew.')
      used = true
      if (typeof request !== 'string' || !request.trim() || Buffer.byteLength(request.trim()) > 4000) {
        fail('El pedido del operador debe tener entre 1 y 4000 bytes.')
      }
      try {
        await verifyEmpty()
        const text = request.trim().replace(/\r\n?/g, '\n')
        await draft.fill(text)
        if (page.url() !== project.href || await draft.inputValue() !== text) throw Error()
        expected = text
        const [response] = await Promise.all([
          page.waitForResponse(res => res.url() === endpoint && res.request() === sent, { timeout: 17000 }),
          button.click(),
        ])
        const { job } = response.ok() ? await response.json() : {}
        if (!uuid.test(job?.id) || job.scope !== 'global' || job.parentId !== null || job.task ||
            job.threadId !== job.id || job.status !== 'queued') throw Error()
        await context.unroute('**/*', guard)
        return { jobId: job.id, threadId: job.threadId, status: job.status }
      } catch {
        fail(sent ? 'Crew no confirmó el encargo. Revisá el hilo antes de volver a ejecutar el laboratorio.' :
          'No se pudo confirmar un hilo global nuevo. No se envió el pedido.')
      } finally {
        expected = undefined
      }
    }
    return { url: project.href, submit, close }
  } catch (error) {
    await close()
    if (error instanceof UsageError) throw error
    fail('No se pudo comprobar la vista de Sesiones del operador global de Crew.')
  }
}
