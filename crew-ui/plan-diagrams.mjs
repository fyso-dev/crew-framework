// Diagrams in a plan. A plan is an agent's text and is untrusted: a renderer only turns the source of a fenced block
// into SVG markup, and the page shows that markup as an image. An image runs no script, follows no link, loads nothing
// and styles nothing outside itself. Also inlined into the page.

export const diagramLimits = {source:10000, count:12, edges:300, milliseconds:30000}

// The configuration of a diagram is Crew's: what its source says about it (%%{init}%%, front matter) is removed.
export function diagramSource(text) {
  let source = String(text).replace(/\r\n?/g, '\n').replace(/%%\{[\s\S]*?\}%%/g, '')
  while (source.includes('%%{')) source = source.replaceAll('%%{', '%%')
  for (let header; (header = /^\s*---[ \t]*\n[\s\S]*?\n[ \t]*---[ \t]*(?:\n|$)/.exec(source));) source = source.slice(header[0].length)
  return source
}

export const mermaidConfig = {
  startOnLoad:false, securityLevel:'strict', htmlLabels:false, flowchart:{htmlLabels:false}, theme:'default',
  fontFamily:'system-ui, sans-serif', maxTextSize:diagramLimits.source, maxEdges:diagramLimits.edges, suppressErrorRendering:true,
  secure:['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'suppressErrorRendering', 'htmlLabels',
    'flowchart', 'theme', 'themeCSS', 'themeVariables', 'fontFamily', 'altFontFamily', 'dompurifyConfig'],
}

let mermaidLoading, mermaidDrawn = 0

// The library is large. It is read from this server the first time a plan has a diagram, and added as an inline
// script, which the content security policy already allows.
function loadMermaid() {
  return mermaidLoading ??= (async () => {
    const response = await fetch('vendor/mermaid.min.js')
    if (!response.ok) throw Error('Mermaid was not served')
    const script = document.createElement('script')
    script.textContent = await response.text()
    document.head.append(script)
    globalThis.mermaid.initialize(mermaidConfig)
    return globalThis.mermaid
  })().catch(error => { mermaidLoading = undefined; throw error })
}

async function drawMermaid(source) {
  const mermaid = await loadMermaid()
  // Mermaid measures in the document: it gets a box of its own, out of sight, that goes afterwards.
  const box = document.createElement('div')
  box.className = 'diagram-workbench'
  box.setAttribute('aria-hidden', 'true')
  box.inert = true
  document.body.append(box)
  try { return (await mermaid.render('plan-diagram-' + ++mermaidDrawn, diagramSource(source), box)).svg }
  finally { box.remove() }
}

/** One entry per fence language: `async source => SVG markup`. */
export const diagramRenderers = {mermaid:drawMermaid}

/** SVG markup as what an <img> shows, with the title and description the diagram gives itself. */
export function diagramImage(markup) {
  // Parsed apart from the page, where nothing runs or loads, and written again as the XML an image needs.
  const svg = new DOMParser().parseFromString(markup, 'text/html').querySelector('svg')
  const [, , width, height] = (svg?.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  if (!(width > 0 && height > 0)) throw Error('The renderer gave no diagram')
  // Its own size, so that the page only ever shrinks it.
  svg.setAttribute('width', Math.ceil(width))
  svg.setAttribute('height', Math.ceil(height))
  svg.style.maxWidth = ''
  const said = tag => svg.querySelector(':scope > ' + tag)?.textContent.trim()
  return {src:'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg)),
    title:[said('title'), said('desc')].filter(Boolean).join('. ')}
}

/** The image of a diagram, or a failure when its renderer takes too long. */
export function drawDiagram(render, source, milliseconds = diagramLimits.milliseconds) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('The diagram took too long')), milliseconds) })
  return Promise.race([render(source), late]).finally(() => clearTimeout(timer)).then(diagramImage)
}
