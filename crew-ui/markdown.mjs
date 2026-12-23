// Minimal Markdown subset. Produces data nodes, never HTML: a node is a string
// or [tag, attributes, children]. The page builds them with textContent, so raw
// HTML in a transcript is always shown as text. Also inlined into the page.
const inlinePattern = /`([^`\n]+)`|\[([^\]\n]{1,300})\]\((https?:\/\/[^\s()<>"]{1,2000})\)|(https?:\/\/[^\s<>"'`)\]]{1,2000})|\*\*([^\n]{1,600}?)\*\*|~~([^\n]{1,600}?)~~|(?<![\w*])\*(?![\s*])([^*\n]{1,600}?)(?<![\s*])\*(?![\w*])/g

export function parseInline(text, depth = 0) {
  if (depth > 3) return [text]
  const nodes = []
  let last = 0
  for (const match of text.matchAll(inlinePattern)) {
    const [whole, code, label, url, bare, bold, strike, italic] = match
    if (match.index > last) nodes.push(text.slice(last, match.index))
    last = match.index + whole.length
    if (code !== undefined) nodes.push(['code', {}, [code]])
    else if (url !== undefined) nodes.push(['a', {href:url}, parseInline(label, depth + 1)])
    else if (bare !== undefined) {
      const href = bare.replace(/[.,;:!?*]+$/, '')
      nodes.push(['a', {href}, [href]])
      if (href.length < bare.length) nodes.push(bare.slice(href.length))
    }
    else if (bold !== undefined) nodes.push(['strong', {}, parseInline(bold, depth + 1)])
    else if (strike !== undefined) nodes.push(['del', {}, parseInline(strike, depth + 1)])
    else nodes.push(['em', {}, parseInline(italic, depth + 1)])
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

const fence = /^\s{0,3}(`{3,}|~{3,})/
// The first word after the fence names the language of the block.
const fenceLanguage = /^\s{0,3}(?:`{3,}|~{3,})[ \t]*([\w+-]+)(?![^\s])/
const heading = /^\s{0,3}(#{1,6})\s+(.*)$/
const rule = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/
const quote = /^\s{0,3}>\s?/
const item = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const divider = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/
const cells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'))

export function parseMarkdown(source, depth = 0) {
  const lines = String(source).replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  const startsTable = i => lines[i].includes('|') && divider.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')
  const startsBlock = i => fence.test(lines[i]) || heading.test(lines[i]) || rule.test(lines[i])
    || quote.test(lines[i]) || item.test(lines[i]) || startsTable(i)
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    let match
    if ((match = fence.exec(line))) {
      const body = []
      for (i++; i < lines.length && !lines[i].trim().startsWith(match[1]); i++) body.push(lines[i])
      i++
      const lang = fenceLanguage.exec(line)?.[1]
      blocks.push(['pre', lang ? {lang} : {}, [['code', {}, [body.join('\n')]]]])
    } else if ((match = heading.exec(line))) {
      blocks.push(['h' + Math.min(6, match[1].length + 2), {}, parseInline(match[2])])
      i++
    } else if (rule.test(line)) {
      blocks.push(['hr', {}, []])
      i++
    } else if (quote.test(line) && depth < 4) {
      const body = []
      for (; i < lines.length && quote.test(lines[i]); i++) body.push(lines[i].replace(quote, ''))
      blocks.push(['blockquote', {}, parseMarkdown(body.join('\n'), depth + 1)])
    } else if (startsTable(i)) {
      const row = (text, tag) => ['tr', {}, cells(text).map(cell => [tag, {}, parseInline(cell)])]
      const head = row(line, 'th'), body = []
      for (i += 2; i < lines.length && lines[i].includes('|') && lines[i].trim(); i++) body.push(row(lines[i], 'td'))
      blocks.push(['table', {}, [['thead', {}, [head]], ['tbody', {}, body]]])
    } else if ((match = item.exec(line))) {
      const indent = match[1].length, ordered = /\d/.test(match[2]), items = []
      const attributes = ordered && parseInt(match[2], 10) !== 1 ? {start:String(parseInt(match[2], 10))} : {}
      while (i < lines.length) {
        const next = item.exec(lines[i])
        if (!next || next[1].length !== indent || /\d/.test(next[2]) !== ordered) break
        const nested = []
        for (i++; i < lines.length && lines[i].trim() && /^\s/.test(lines[i]) && lines[i].search(/\S/) > indent; i++) nested.push(lines[i])
        const cut = nested.length ? Math.min(...nested.map(text => text.search(/\S/))) : 0
        const children = parseInline(next[3])
        if (nested.length && depth < 4) children.push(...parseMarkdown(nested.map(text => text.slice(cut)).join('\n'), depth + 1))
        else if (nested.length) children.push(nested.join('\n'))
        items.push(['li', {}, children])
        if (i < lines.length && !lines[i].trim() && item.exec(lines[i + 1] ?? '')?.[1].length === indent) i++
      }
      blocks.push([ordered ? 'ol' : 'ul', attributes, items])
    } else {
      const body = [line]
      for (i++; i < lines.length && lines[i].trim() && !startsBlock(i); i++) body.push(lines[i])
      blocks.push(['p', {}, parseInline(body.join('\n'))])
    }
  }
  return blocks
}
