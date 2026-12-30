function oneLine(value) {
  return value.replace(/\s+/g, ' ').trim()
}

// Bullets under every matching level-two heading, ignoring fences and comments.
// `malformed` reports section content that is not a non-empty, single-line bullet.
export function sectionBullets(body, heading) {
  const bullets = []
  let malformed = false
  let inSection = false
  let fence
  let inComment = false
  let continuationIndent
  const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/
  for (const sourceLine of body.split('\n')) {
    const rawLine = sourceLine.replace(/^[ \t]+/, prefix => {
      let width = 0
      for (const character of prefix) width += character === '\t' ? 4 - width % 4 : 1
      return ' '.repeat(width)
    })
    if (fence) {
      const marker = fencePattern.exec(rawLine)
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined
      }
      continue
    }
    let line = ''
    let start = 0
    for (const delimiter of rawLine.matchAll(/<!--|-->/g)) {
      if (!inComment && delimiter[0] === '<!--') {
        line += rawLine.slice(start, delimiter.index)
        inComment = true
      } else if (inComment && delimiter[0] === '-->') {
        start = delimiter.index + delimiter[0].length
        inComment = false
      }
    }
    if (!inComment) line += rawLine.slice(start)
    const marker = fencePattern.exec(line)
    if (marker) {
      fence = marker[1]
      if (inSection) malformed = true
      continuationIndent = undefined
      continue
    }
    if (/^ {0,3}#{1,2}(?:\s|$)/.test(line)) {
      inSection = heading.test(line)
      continuationIndent = undefined
      continue
    }
    if (!inSection) continue
    const indent = /^ */.exec(line)[0].length
    if (continuationIndent !== undefined && indent >= continuationIndent && line.trim()) {
      bullets[bullets.length - 1] += ' ' + oneLine(line)
      malformed = true
      continue
    }
    const bullet = /^( {0,3}(?:[-+*]|[0-9]{1,9}[.)])(?: +|$))(?:\[[ xX]\](?: +|$))?(.*)$/.exec(line)
    if (bullet && bullet[2].trim()) {
      bullets.push(oneLine(bullet[2]))
      continuationIndent = bullet[1].length
    } else if (line.trim()) {
      malformed = true
      continuationIndent = undefined
    }
  }
  return { bullets, malformed }
}
