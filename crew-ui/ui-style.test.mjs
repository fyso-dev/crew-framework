// Type, color and control rules of the dashboard style block.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { chatOptions } from './operator-chat.mjs'
import { template } from './server.mjs'

const html = await readFile(new URL('./index.html', import.meta.url), 'utf8')
const css = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>')).replace(/\/\*[\s\S]*?\*\//g, '')

/** Innermost rules, so the ones inside @media and @container are included. */
const rules = text => [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({selector:selector.trim(), body}))
const values = (body, property) => [...body.matchAll(new RegExp('(?:^|;)\\s*' + property + '\\s*:\\s*([^;]+)', 'g'))].map(match => match[1].trim())
const sizes = body => [
  ...values(body, 'font-size').flatMap(value => [...value.matchAll(/(\d*\.?\d+)px/g)].map(match => Number(match[1]))),
  ...values(body, 'font').flatMap(value => [value.match(/(\d*\.?\d+)px/)?.[1]].filter(Boolean).map(Number)),
]
const root = rules(css).find(rule => rule.selector === ':root').body
const token = name => values(root, '--fy-' + name)[0]
/** The skins the page declares; the first one is what :root paints, the others are a block each. */
const skinNames = [...html.match(/const crewSkins = \{([^}]*)\}/)[1].matchAll(/(\w+):/g)].map(([, name]) => name)
const added = skinNames.slice(1)
const block = name => ':root[data-skin=' + name + ']'
const skinBody = name => rules(css).filter(rule => rule.selector === block(name)).map(rule => rule.body).join(';')
/** A token as each skin paints it: what the skin does not set stays Crew's, and a token may name another one. */
const skins = Object.fromEntries(skinNames.map(skin => {
  const read = name => (skin === skinNames[0] ? undefined : values(skinBody(skin), '--fy-' + name)[0]) ?? token(name)
  const color = name => { const value = read(name), other = /^var\(--fy-([\w-]+)\)$/.exec(value)?.[1]; return other ? color(other) : value }
  return [skin, color]
}))
/** Control heights are tokens: read them back as the sizes they stand for. */
const sized = body => body.replace(/var\(--fy-(control(?:-sm)?)\)/g, (_, name) => token(name))
const literalColor = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|(?<![-\w])(?:white|black)(?![-\w])/i
const colorProperty = /(color|^background(-image)?|^border(-(top|right|bottom|left)|-(block|inline)(-(start|end))?)?|^border-image(-source)?|^outline|shadow|^fill|^stroke|^text-decoration|^column-rule|^filter)$/i
/** The only words a color may be written with, and the ones that shape a border, shadow or stripe around it. */
const plainWords = new Set(['transparent', 'currentcolor', 'inherit', 'none',
  'solid', 'dashed', 'dotted', 'inset', 'underline', 'linear-gradient', 'repeating-linear-gradient', 'calc', 'to', 'top', 'right', 'bottom', 'left',
  'stretch', 'repeat', 'round', 'space', 'fill'])
/** What a color value holds once var() is gone, its fallback kept, that is not in the whitelist. */
const namedColors = value => {
  let rest = value.replace(/url\([^)]*\)/g, ''), previous
  do { previous = rest; rest = rest.replace(/var\(\s*--[\w-]+\s*(?:,((?:[^()]|\([^()]*\))*))?\)/g, ' $1 ') } while (rest !== previous)
  const hex = rest.match(/#[0-9a-z]+/gi) ?? []
  const words = rest.replace(/#[0-9a-z]+/gi, ' ').replace(/(?<![a-z_-])-?\d*\.?\d+(?:[a-z]+|%)?/gi, ' ').match(/[a-z][a-z-]*/gi) ?? []
  return [...hex, ...words.filter(word => !plainWords.has(word.toLowerCase()))]
}
const dataUrl = /url\(\s*(?:(["'])(data:(?:(?!\1)[\s\S])*)\1|(data:[^)"']*))\s*\)/g
/** The image a data: URL carries, readable. */
const decoded = url => {
  const at = url.indexOf(','), body = url.slice(at + 1)
  if (/;base64$/i.test(url.slice(0, at))) return Buffer.from(body, 'base64').toString()
  return body.replace(/%([0-9a-f]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
}
const skinRules = added.flatMap(name => [block(name), block(name) + ' ::backdrop'])
/** Rules that may define tokens: each skin's block and the backdrop, which older browsers leave without inheritance. */
const tokenRules = [':root', '::backdrop', ...skinRules]
/** The conditional blocks of a style sheet, whose tokens would hold only sometimes. */
const conditional = text => [...text.matchAll(/@(?:media|supports|container)([^{]*)\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g)]
  .map(([, condition, body]) => ({condition:condition.trim(), body}))
const mouseOnly = 'not all and (any-pointer:coarse)'
/** Only the backdrop copies, and the control sizes a skin keeps for the mouse, may depend on a condition. */
const conditionalTokens = text => conditional(text).flatMap(({condition, body}) => rules(body).flatMap(({selector, body}) => body.split(';')
  .map(declaration => declaration.split(':')[0].trim())
  .filter(name => name.startsWith('--fy-') && !selector.endsWith('::backdrop') &&
    !(condition === mouseOnly && skinRules.includes(selector) && /^--fy-control(-sm)?$/.test(name)))
  .map(name => '@' + condition + ' ' + selector + ' { ' + name + ' }')))
/** Declarations of a style sheet that write a color of their own. */
const colorsIn = text => [
  ...[...text.matchAll(dataUrl)].flatMap(([, , quoted, bare]) => colorsOutside(decoded(quoted ?? bare))),
  ...conditionalTokens(text),
  ...rules(text.replace(dataUrl, 'none')).flatMap(({selector, body}) => body.split(';').filter(declaration => {
    const [property, ...rest] = declaration.split(':'), name = property.trim(), value = rest.join(':')
    if (name.startsWith('--fy-')) return !tokenRules.includes(selector)
    if (name.startsWith('--')) return namedColors(value).length > 0
    return colorProperty.test(name) && namedColors(value).length > 0
  }).map(declaration => selector + ' { ' + declaration.trim() + ' }')),
]
/** Where a script or a tag gives a color, or a whole style. */
const colorTarget = new RegExp([
  /\.style(?:\[[^\]]*\])?\s*=(?!=)/,
  /\.style\.(?:color|background\w*|border\w*|outline\w*|boxShadow|textShadow|fill|stroke|caretColor|accentColor|filter)\s*=(?!=)/,
  /\.(?:cssText|fillStyle|strokeStyle|shadowColor)\s*=(?!=)/,
  /(?<![\w-])['"]?(?:fill|stroke|stop-color|flood-color|bgcolor|color|background|backgroundColor|borderColor)['"]?\s*[:=](?!=)/,
  /\sstyle=(?=['"])/,
  /(?:setAttribute|setProperty)\(\s*['"](?:fill|stroke|stop-color|color|background|background-color|border-color|style|--[\w-]+)['"]\s*,/,
].map(pattern => pattern.source).join('|'), 'g')
/** The literals an assigned value can turn into: one, or the branches of a choice between them. */
const chain = /^\s*(?:[^'"`;,\n<>{}]*?(?:\?|===?|!==?|\|\|)\s*)?(?:(['"`])(?:(?!\1)[^\n])*\1)(?:\s*(?:\?\?|\?|:|\|\||&&|\+|===?|!==?)[^'"`;,\n<>{}]*?(['"`])(?:(?!\2)[^\n])*\2)*/
const assigned = text => [...text.matchAll(colorTarget)].flatMap(match => {
  const value = chain.exec(text.slice(match.index + match[0].length, match.index + match[0].length + 400))?.[0] ?? ''
  // What a value is compared with is not what gets painted.
  return [...value.replace(/[=!]==?\s*(['"`])(?:(?!\1).)*\1/g, '').matchAll(/(['"`])((?:(?!\1).)*)\1/g)]
    .map(([, , literal]) => literal.replace(/\$\{[^}]*\}/g, ' '))
    .filter(literal => (literal.includes(':') ? colorsIn('inline{' + literal + '}') : namedColors(literal)).length)
    .map(literal => match[0].trim() + ' ' + literal)
})
/** The same for what is not in the style block: inline styles, SVG attributes and scripts. */
const colorsOutside = text => [
  // A color written out, wherever it is. A short hex that is the id of an element is a selector, as '#feed' is.
  ...(text.match(/(?<![&\w])#(?:[0-9a-f]{8}|[0-9a-f]{6})(?![\w-])|(['"`])#[0-9a-f]{3,4}\1|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/gi) ?? [])
    .filter(found => !template.includes('id="' + found.replace(/['"`#]/g, '') + '"')),
  // A color by name, where a color is given.
  ...assigned(text),
]
const luminance = hex => {
  const full = hex.length === 4 ? [...hex.slice(1)].map(digit => digit + digit).join('') : hex.slice(1)
  return [0, 2, 4].map(at => parseInt(full.slice(at, at + 2), 16) / 255)
    .map(channel => channel <= .03928 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
    .reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0)
}
const contrast = (one, two) => {
  const [light, dark] = [luminance(one), luminance(two)].sort((a, b) => b - a)
  return (light + .05) / (dark + .05)
}
/** Declarations of the rules naming the selector exactly, optionally inside one at-rule. */
const declared = (selector, text = css) => rules(text)
  .filter(rule => rule.selector.split(/,(?![^(]*\))/).some(part => part.trim() === selector)).map(rule => rule.body).join(';')
/** Selector lists split on top-level commas and compounds on top-level combinators. */
const split = (text, separator) => {
  const parts = []
  let depth = 0, from = 0
  for (let at = 0; at < text.length; at++) {
    if ('(['.includes(text[at])) depth++
    else if (')]'.includes(text[at])) depth--
    else if (!depth && separator.test(text[at])) { parts.push(text.slice(from, at)); from = at + 1 }
  }
  return [...parts, text.slice(from)].map(part => part.trim()).filter(Boolean)
}
const compare = (one, two) => one[0] - two[0] || one[1] - two[1] || one[2] - two[2]
const specificity = selector => {
  const total = [0, 0, 0]
  const add = other => other.forEach((value, at) => { total[at] += value })
  let rest = selector.replace(/:(is|not|has|where)\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g, (_, name, list) => {
    if (name !== 'where') add(split(list, /,/).map(specificity).sort(compare).at(-1))
    return '*'
  })
  const take = (pattern, at) => { rest = rest.replace(pattern, () => { total[at]++; return '*' }) }
  take(/\[[^\]]*\]/g, 1)
  take(/::[\w-]+/g, 2)
  take(/:[\w-]+(\([^)]*\))?/g, 1)
  take(/#[\w-]+/g, 0)
  take(/\.[\w-]+/g, 1)
  take(/(?<![\w*-])[a-z][\w-]*/gi, 2)
  return total
}
/** Every selector of the style block on its own, in source order. */
const flat = rules(css).flatMap(({selector, body}, order) => split(selector, /,/).map(part => ({part, body, order})))
const compounds = part => split(part.replace(/\s*([>+~])\s*/g, ' '), /\s/)
/** Whether the compound can select the element; states such as :hover are conditions, not identity. */
const fits = (compound, element) => {
  if (compound.includes('::')) return false
  let rest = compound
  const lists = []
  rest = rest.replace(/:(is|where)\(((?:[^()]|\([^()]*\))*)\)/g, (_, name, list) => { lists.push(split(list, /,/)); return '' })
  rest = rest.replace(/:(not|has)\((?:[^()]|\([^()]*\))*\)/g, '').replace(/:[\w-]+(\([^)]*\))?/g, '')
  const tag = rest.match(/^[a-z][\w-]*/i)?.[0]
  return (!tag || tag === element.tag) &&
    [...rest.matchAll(/[#.][\w-]+|\[[^\]]*\]/g)].every(([token]) => element.is.includes(token.replace(/["']/g, ''))) &&
    lists.every(list => list.some(option => fits(option, element)))
}
/** The rule subject is the element and each ancestor compound names something around it. */
const matches = (part, element) => {
  const chain = compounds(part)
  return fits(chain.at(-1), element) && chain.slice(0, -1).every(ancestor =>
    (ancestor.match(/:is\(([^)]*)\)/)?.[1].split(',') ?? [ancestor])
      .some(option => [...option.matchAll(/[#.][\w-]+/g)].every(([token]) => element.within.includes(token))))
}
/** The declaration that wins the cascade for the element, as if every media query applied. */
const winner = (element, property) => flat
  .filter(rule => values(rule.body, property).length && matches(rule.part, element))
  .sort((one, two) => compare(specificity(one.part), specificity(two.part)) || one.order - two.order)
  .map(rule => values(rule.body, property).at(-1)).at(-1)
const button = (is, within = []) => ({tag:'button', is, within})
const touch = css.match(/@media\s*\(any-pointer:coarse\)\s*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g)?.join('\n') ?? ''

test('text is at least 12 px, except counters at 11 px', () => {
  for (const {selector, body} of rules(css)) for (const size of sizes(body)) {
    if (size > 0) assert.ok(size >= 12 || (size === 11 && /count|\.more|\.step-chip \.n/.test(selector)), selector + ' ' + size)
  }
})

test('weight 700 is kept for the brand', () => {
  for (const {selector, body} of rules(css)) {
    const heavy = values(body, 'font-weight').some(value => /^(700|800|900|bold)/.test(value)) ||
      values(body, 'font').some(value => /(^|\s)(700|800|900|bold)\s/.test(value))
    if (heavy) assert.equal(selector, '.brand')
  }
})

test('text and status pairs reach AA contrast in every skin, and rings and borders stand out', () => {
  for (const [skin, color] of Object.entries(skins)) {
    for (const [text, back] of [['mute','track'],['mute','bg'],['mute','surface'],['mute','accent-tint'],['body','track'],
      ['accent-hover','accent-soft'],['accent','surface'],['ok','ok-bg'],['warn','warn-bg'],['down','down-bg'],
      ['on-accent','accent-fill'],['on-accent','accent-fill-hover'],['on-accent','down-fill'],
      ['text','surface'],['body','surface'],['text','selected'],['accent-hover','selected'],['accent','bg'],['accent','accent-tint'],['ok','surface'],['warn','surface'],['down','surface']])
      assert.ok(contrast(color(text), color(back)) >= 4.5, skin + ': ' + text + ' on ' + back)
    for (const back of ['bg','surface']) assert.ok(contrast(color('accent'), color(back)) >= 3, skin + ': focus ring on ' + back)
  }
  for (const skin of added) assert.ok(contrast(skins[skin]('line-2'), skins[skin]('surface')) >= 1.6, skin + ' borders')
})

test('a skin only gives the tokens other values', () => {
  const tokens = [...root.matchAll(/(--fy-[\w-]+)\s*:\s*([^;]+)/g)]
  const needed = tokens.filter(([, name, value]) => literalColor.test(value) || /^--fy-(r\d|r-\w+|pill)$/.test(name)).map(([, name]) => name)
  assert.ok(needed.length > 30 && added.length)
  for (const skin of added) {
    assert.deepEqual(needed.filter(name => !values(skinBody(skin), name).length), [], skin)
    assert.match(values(skinBody(skin), 'color-scheme').join(), /^(light|dark)$/, skin)
    assert.deepEqual(skinBody(skin).split(';').map(line => line.split(':')[0].trim())
      .filter(property => property && property !== 'color-scheme' && !property.startsWith('--fy-')), [], skin)
  }
  assert.deepEqual(rules(css).map(rule => rule.selector).filter(selector => selector.includes('data-skin') && !tokenRules.includes(selector)), [])
})

test('with a coarse pointer the control tokens stay as they are in Crew, whatever the skin', () => {
  // What applies on touch: everything but the block kept for the mouse.
  const onTouch = css.replace(/@media not all and \(any-pointer:coarse\)\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
  assert.notEqual(onTouch, css)
  const set = rules(onTouch).filter(({body}) => /--fy-control(-sm)?\s*:/.test(body))
  assert.deepEqual(set.map(rule => rule.selector), [':root'])
  assert.deepEqual([values(set[0].body, '--fy-control'), values(set[0].body, '--fy-control-sm')], [['32px'], ['28px']])
})

test('compact controls are for the mouse: touch keeps the sizes every skin has', () => {
  const mouse = conditional(css).filter(({condition}) => condition === mouseOnly).map(({body}) => body).join('')
  for (const skin of added) for (const name of ['--fy-control','--fy-control-sm'])
    assert.deepEqual(values(skinBody(skin), name), values(declared(block(skin), mouse), name), skin + ' ' + name + ' is set nowhere else')
  assert.deepEqual(['--fy-control','--fy-control-sm'].map(name => values(declared(block('vscode'), mouse), name)), [['28px'], ['24px']])
})

test('placeholders and disabled fields keep readable text', () => {
  assert.doesNotMatch(css, /::placeholder\s*\{[^}]*opacity:\.\d/)
  assert.doesNotMatch(css, /:is\(input,select,textarea\):disabled\s*\{[^}]*opacity:\.\d/)
})

test('buttons are 32 px, 28 px compact and 44 px on touch', () => {
  for (const button of ['button.pill', '.thread-link', '.thread-back']) {
    assert.match(sized(declared(button)), /min-height:32px/, button)
    assert.match(declared(button), /border-radius:var\(--fy-r2\)/, button)
    assert.match(declared(button, touch), /min-height:44px/, button + ' touch')
  }
  assert.match(sized(declared('button.pill.sm')), /min-height:28px/)
  assert.match(declared('button.pill.sm', touch), /min-height:44px/)
  assert.match(declared('button.pill.danger'), /color:var\(--fy-down\)/)
  assert.match(declared('button.pill.ghost'), /background:transparent/)
  // Nothing may shrink or enlarge them again from a view-specific rule.
  for (const {selector, body} of rules(css)) {
    if (!/(#session-controls|#task-queue-controls|#personal-note)\b.*\bbutton$/.test(selector)) continue
    assert.doesNotMatch(body, /(min-)?height:|font-size:|padding:/, selector)
  }
})

test('touch targets keep 44 px against every later or stronger rule', () => {
  const submit = '[type=submit]'
  const targets = {
    pill:button(['.pill', '.soft']),
    ticketRow:button(['.navitem'], ['#project-nav', '#attention-list', '.ticket-list']),
    skinChoice:{tag:'select', is:['#skin'], within:['#project-nav', '#nav-tools', '.nav-tools', '.skin-choice']},
    zoomChoice:{tag:'select', is:['#zoom'], within:['#project-nav', '#nav-tools', '.nav-tools', '.skin-choice', '.zoom-choice']},
    attentionAll:button(['.pill', '.line', '#attention-all'], ['#project-nav', '#attention']),
    queueStop:button(['.pill', '.danger'], ['#project-nav', '#review-queue', '.queue-actions']),
    queueEntry:button(['.navitem'], ['#project-nav', '#review-queue']),
    pausedQueue:{tag:'summary', is:[], within:['#project-nav', '#review-queue', 'details']},
    archivedToggle:{tag:'summary', is:['#archived-summary'], within:['#project-nav', '#archived-sessions']},
    taskFilter:{tag:'select', is:['#task-filter'], within:['#project-nav']},
    compact:button(['.pill', '.line', '.sm'], ['#personal-note']),
    notice:button([], ['#operator-alerts', '.operator-notice', '.operator-notice-actions', '#operator-chat']),
    step:button(['.step-chip'], ['.flow-stepper', '#task-pipeline']),
    back:button(['.operator-thread-back'], ['#operator-chat']),
    conversationBack:button(['.operator-thread-back'], ['#conversations']),
    jump:button(['.jump-latest'], ['#operator-widget']),
    send:button(['.pill', '.soft', submit], ['#operator-compose', '#operator-chat']),
    reply:button([submit], ['#operator-chat', '.operator-job', '.operator-inline']),
    segment:button(['#operator-to-ticket'], ['#operator-chat', '#operator-destination', '.operator-segments']),
    looseThread:{tag:'select', is:[], within:['#operator-chat', '#operator-destination']},
    respond:button(['.operator-reply'], ['#operator-chat', '.operator-job', '.operator-actions']),
    catalog:button([], ['#catalog-controls']),
    assignment:button(['.pill', '.sm', '.ghost'], ['#thread-pane']),
    toolRow:{tag:'summary', is:[], within:['#thread-pane', '.tool-batch']},
    stageLink:{tag:'a', is:['.stage-step'], within:['.stage-line', '#task-gantt']},
    stageToggle:button(['.pill', '.line', '.sm', '.stage-toggle'], ['#task-gantt']),
    newTab:{tag:'a', is:['.thread-link', '#thread-new-tab'], within:['#thread-pane']},
    flowsHelp:button(['.pill', '.line', '.sm', '.flow-help', '#flows-help'], ['#flows', '.flow-strip']),
    runToggle:button(['.flow-toggle'], ['#flows', '.flow-run', '.run-head']),
    replyClose:button([], ['#operator-chat', '#operator-compose', '.operator-replying']),
    menuButton:{tag:'summary', is:['#ticket-menu-button'], within:['.task-header', '#ticket-menu']},
    menuRow:{tag:'summary', is:[], within:['.task-header', '#ticket-menu', '#personal-note', 'details']},
    openNav:button(['.pill', '.line', '#open-nav'], ['.topbar']),
    openOperator:button(['.pill', '.line', '#open-operator'], ['.topbar', '.controls']),
    drawerClose:button(['.pill', '.line', '.sm', '.drawer-close'], ['#operator-chat', '.operator-head']),
    viewLink:{tag:'a', is:['.navitem'], within:['#project-nav', '#primary-nav']},
    operatorDetails:{tag:'summary', is:[], within:['#operator-chat', '#operator-details']},
    viewSwitch:{tag:'label', is:[], within:['#project-nav', '#nav-tools', '.nav-tools', '.seg']},
    timelineStage:{tag:'a', is:['.session-link'], within:['#task-gantt', '.stage-timeline', '.gantt', '.gantt-row']},
    copyCommands:{tag:'summary', is:[], within:['#actions', '.card', '.action-commands']},
    inspectionLink:{tag:'a', is:[], within:['#task-inspection', '.inspection-row', 'h3']},
    auditTask:{tag:'a', is:['.session-link', '[data-audit-task]'], within:['#board-items']},
    conclusion:{tag:'summary', is:[], within:['#task-evidence', '#task-review-result', 'details']},
    pullRequest:{tag:'a', is:['.pill', '.soft', '.session-link'], within:['#task-evidence', '#task-pull-requests']},
    history:{tag:'summary', is:[], within:['.thread-history']},
    roleFilter:{tag:'select', is:['#conversation-role'], within:['#narrative-pane', '.pane-bar']},
    stageSelect:{tag:'select', is:['#task-status'], within:['#ticket-controls', '#session-controls', '#task-editor']},
    resources:{tag:'summary', is:['#crew-label'], within:['#narrative-pane', '.live-crew']},
  }
  assert.deepEqual(Object.entries(targets).map(([name, element]) => [name, winner(element, 'min-height')])
    .filter(([, height]) => !(Number.parseFloat(height) >= 44)), [])
  // Icon buttons, and the toggle that is only a chevron on a narrow panel: the height alone would leave them too thin.
  for (const name of ['stageToggle', 'newTab', 'flowsHelp', 'runToggle', 'replyClose', 'menuButton', 'segment', 'drawerClose'])
    assert.ok(Number.parseFloat(winner(targets[name], 'min-width')) >= 44, name + ' width')
  // The wider toggle gets its own grid column, so it does not cover the run name beside it.
  assert.match(declared('.flow-run', touch), /--run-tog:44px/)
  for (const columns of values(declared('.run-head'), 'grid-template-columns')) assert.match(columns, /^var\(--run-tog,var\(--fy-control-sm\)\) /)
})

test('no rule outranks the disabled field colors', () => {
  const disabled = flat.find(rule => rule.part === ':is(input,select,textarea):disabled')
  const ids = [...html.matchAll(/<(?:input|select|textarea)\b[^>]*\bid="([^"]+)"/g)].map(([, id]) => '#' + id)
  const field = compound => !compound.includes('::') && !compound.includes(':disabled') &&
    (/(^|[(,])(input|select|textarea)(?![\w-])/.test(compound.replace(/:(not|has)\([^)]*\)/g, '')) ||
      ids.some(id => new RegExp(id + '(?![\\w-])').test(compound)))
  const painted = flat.filter(rule => field(compounds(rule.part).at(-1)) &&
    ['color', 'background', 'background-color'].some(property => values(rule.body, property).length))
  assert.ok(painted.length)
  assert.deepEqual(painted.filter(({part, order}) => {
    const rank = compare(specificity(part), specificity(disabled.part))
    return rank > 0 || (rank === 0 && order > disabled.order)
  }).map(rule => rule.part), [])
})

test('disclosures outside cards share one chevron', () => {
  for (const scope of ['.task-header','#narrative-pane','#thread-pane','#operator-chat','#review-queue','#archived-sessions']) {
    const hidden = rules(css).filter(rule => /summary::-webkit-details-marker$/.test(rule.selector) && rule.selector.includes(scope))
    assert.ok(hidden.some(rule => /display:none/.test(rule.body)), scope + ' native marker')
    const chevron = rules(css).filter(rule => /summary::before$/.test(rule.selector) && rule.selector.includes(scope))
    assert.equal(chevron.filter(rule => /border-width:0 1\.5px 1\.5px 0/.test(rule.body)).length, 1, scope + ' chevron')
    // It turns when open, also where the container is the <details> itself.
    const own = new RegExp('<details id="' + scope.slice(1) + '"').test(html)
    assert.ok(flat.some(({part, body}) => /rotate\(45deg\)/.test(body) && (own
      ? part === scope + '[open] > summary::before'
      : part.includes(scope) && part.endsWith(' details[open] > summary::before'))), scope + ' open chevron')
  }
})

test('an interrupted Gantt span is amber, like its label', () => {
  assert.match(declared('.gantt-piece[data-tone=interrupted]'), /background:var\(--fy-warn\)/)
})

test('drop shadows are only on menus, dialogs and the floating button', () => {
  for (const {selector, body} of rules(css)) for (const shadow of values(body, 'box-shadow')) {
    // Rings and side bars have no offset-and-blur; they are not elevation.
    if (shadow === 'none' || /^(inset |0 0 0 )/.test(shadow)) continue
    assert.match(selector, /\.project-popover|\.ticket-menu-panel|#start-session|#board-confirm|\.jump-latest/, shadow)
  }
})

test('no rule holds a color of its own', () => {
  assert.deepEqual(colorsIn(css), [])
})

test('the guard catches colors however they are written', () => {
  for (const value of ['red', 'Canvas', 'oklch(60% .2 30)', 'hwb(0 0% 0%)', 'lab(50% 40 30)', 'color-mix(in srgb, var(--fy-accent) 50%, white)',
    'var(--fy-line, #ddd)', '1px solid ButtonText']) assert.ok(colorsIn('a{border:' + value + '}').length, value)
  for (const sheet of ['a{--tone:red}', 'a{border-image:linear-gradient(red,blue) 1}', 'a{border-image-source:linear-gradient(red,blue)}',
    'a{background:url("data:image/svg+xml;utf8,<svg fill=\'red\'/>")}', 'a{mask:url("data:image/svg+xml,%3Csvg%20fill=%22%23ff0000%22/%3E")}',
    'a{background:url(data:image/svg+xml;base64,' + Buffer.from('<rect stroke="teal"/>').toString('base64') + ')}',
    '@media(max-width:850px){:root{--fy-bg:#000}}', '@media print{' + block('vscode') + '{--fy-r2:0}}',
    '@media ' + mouseOnly + '{:root{--fy-control:20px}}']) assert.ok(colorsIn(sheet).length, sheet)
  for (const sheet of ['@media print{::backdrop{--fy-backdrop:transparent}}', '@media ' + mouseOnly + '{' + block('vscode') + '{--fy-control:28px}}',
    'a{--run-tog:44px}', 'a{background:url("data:image/svg+xml,%3Csvg%20fill=%22none%22/%3E")}']) assert.deepEqual(colorsIn(sheet), [], sheet)
  for (const value of ['transparent', 'currentColor', 'inherit', 'none', '1px dashed var(--fy-line)', 'inset 3px 0 0 var(--fy-accent)',
    'repeating-linear-gradient(120deg,var(--fy-queued-1) 0 3px,var(--fy-queued-2) 3px 6px)']) assert.deepEqual(colorsIn('a{box-shadow:' + value + '}'), [], value)
  assert.ok(colorsIn('.card{--fy-surface:#fff}').length, 'a token defined outside the token rules')
  for (const code of ["node.style.color = 'red'", "node.setAttribute('fill', 'teal')", '<rect fill="white"/>', '<i style="color:Canvas">',
    "node.style.cssText = 'border:1px solid red'", "paint({stroke:'#abc'})", "const tone = 'oklch(60% .2 30)'", "node.style.setProperty('color','red')",
    "node.style = 'color:red'", "node.style.color = failed ? 'red' : 'inherit'", "node.style.background = state === 'x' ? 'none' : 'teal'",
    'node.style.color = `red`', 'node.style = `width:1px;color:${tone} red`', "context.fillStyle = 'red'", "node.style.setProperty('--tone', 'red')"])
    assert.ok(colorsOutside(code).length, code)
  for (const code of ["node.style.color = state === 'red' ? 'inherit' : 'transparent'", "node.style.width = 100 * share + '%'",
    "node.style.left = 'min(calc(100% - 3px),' + at + '%)'", '<svg fill="none" stroke="currentColor" aria-hidden="true">', "node.style.display = 'none'"])
    assert.deepEqual(colorsOutside(code), [], code)
})

test('no inline style, SVG attribute or script holds a color, except the brand and the mascots', () => {
  const between = (text, start, end) => {
    const from = text.indexOf(start), to = text.indexOf(end, from)
    assert.ok(from >= 0 && to > from, start)
    return text.slice(0, from) + text.slice(to + end.length)
  }
  let outside = between(template, '<style>', '</style>')
  outside = between(outside, '<div class="brand"><svg', '</svg>')
  outside = between(outside, 'const MASCOT_BODIES', 'function icon(')
  assert.deepEqual(colorsOutside(outside), [])
})

test('the backdrop has its own copy of its tokens, for browsers where it inherits none', () => {
  // Every var() a backdrop rule reads.
  const needed = [...new Set(flat.filter(rule => rule.part.endsWith('::backdrop'))
    .flatMap(rule => [...rule.body.matchAll(/var\((--fy-[\w-]+)/g)].map(([, name]) => name)))]
  assert.deepEqual(needed.sort(), ['--fy-backdrop', '--fy-backdrop-board'])
  for (const skin of skinNames) for (const name of needed)
    assert.deepEqual(values(declared(skin === skinNames[0] ? '::backdrop' : block(skin) + ' ::backdrop'), name), [skins[skin](name.slice(5))], skin + ' ' + name)
})

test('the chat styles hold no color of their own, fallbacks included', () => {
  const {chatStyle, messageStyles, textInput, inputAreaStyle} = chatOptions()
  const text = JSON.stringify({chatStyle, messageStyles, textInput, inputAreaStyle})
  assert.doesNotMatch(text, literalColor)
  assert.equal(messageStyles.default.user.bubble.backgroundColor, 'var(--fy-accent-fill)')
  assert.equal(messageStyles.default.user.bubble.color, 'var(--fy-on-accent)')
})

test('white text sits on the fill tokens, never on the text accent or red', () => {
  const filled = rules(css).filter(({body}) => values(body, 'color').includes('var(--fy-on-accent)'))
    .map(({selector, body}) => ({selector, backs:[...values(body, 'background'), ...values(body, 'background-color')]}))
    .filter(rule => rule.backs.length)
  assert.ok(filled.length >= 6)
  assert.deepEqual(filled.filter(({backs}) => !backs.every(back => /^var\(--fy-[\w-]+-fill(-hover)?\)$/.test(back))), [])
  // Their hover rules repeat only the background.
  for (const selector of ['button.pill.soft:hover:not(:disabled,[aria-disabled=true])', '#operator-compose button[type=submit]:hover:not(:disabled)'])
    assert.match(declared(selector), /background:var\(--fy-accent-fill-hover\)/, selector)
})

test('round marks stay round and nothing keeps a large corner of its own, whatever the skin', () => {
  // A dot or a numbered circle is as wide as it is tall: the pill radius is a skin's to square off.
  assert.deepEqual(flat.filter(({body}) => values(body, 'border-radius').some(value => value.includes('--fy-pill')))
    .filter(({body}) => values(body, 'width').length && values(body, 'width').join() === values(body, 'height').join()).map(rule => rule.part), [])
  for (const [selector, radius] of [['.dot','50%'], ['#connection::before','50%'], ['.how .n','50%'],
    ['.navitem .count.warn','999px'], ['.mascot-stack .more','999px']])
    assert.equal(values(declared(selector), 'border-radius').at(-1), radius, selector)
  const corners = flat.flatMap(({part, body}) => [...body.matchAll(/(?:^|;)\s*border(?:-[\w-]+)?-radius\s*:\s*([^;]+)/g)]
    .filter(([, value]) => (value.match(/\d*\.?\d+(?=px)/g) ?? []).some(size => Number(size) > 4 && size !== '999'))
    .map(([, value]) => part + ' ' + value.trim()))
  assert.deepEqual(corners, [])
})

test('the unpicked operator tab answers the pointer where a skin asks for it, and not in Crew', () => {
  assert.match(declared('#operator-destination button:not([aria-pressed=true],:disabled):hover'), /background:var\(--fy-tab-hover\)/)
  assert.equal(token('tab-hover'), 'transparent')
  assert.equal(values(skinBody('vscode'), '--fy-tab-hover')[0], 'var(--fy-hover)')
})

test('control heights come from the tokens', () => {
  assert.equal(token('control'), '32px')
  assert.equal(token('control-sm'), '28px')
  // A worktree row is a line of a list and the brand a logo: neither is a control.
  assert.deepEqual(flat.filter(({part, body}) => !/\.wt-row|\.brand/.test(part) &&
    ['height', 'min-height', 'width', 'min-width', 'min-block-size', 'min-inline-size']
      .some(property => values(body, property).some(value => value === '32px' || value === '28px'))).map(rule => rule.part), [])
})

const media = query => css.match(new RegExp('@media\\s*\\(' + query + '\\)\\s*\\{((?:[^{}]*\\{[^{}]*\\})*)[^{}]*\\}', 'g'))?.join('\n') ?? ''

test('on a narrow screen the tickets that need attention stack, so all five and the selected one show', () => {
  // The drawer is the same column as the wide sidebar: no rule of a narrow screen lays the list in a row.
  assert.match(declared('nav'), /flex-direction:column/)
  assert.match(declared('#attention'), /flex-direction:column/)
  const narrow = media('max-width:850px')
  for (const selector of ['nav', '#attention-list', '.ticket-list', '.ticket-list .navitem', '.navitem'])
    assert.doesNotMatch(declared(selector, narrow), /flex-direction:row|overflow-x|max-width|width:/, selector)
})

test('the review queue stays at the bottom of the sidebar, within a third of its height', () => {
  // In the column and in the drawer alike: both scroll on their own.
  const queue = declared('#review-queue')
  assert.match(queue, /position:sticky/)
  assert.match(queue, /bottom:0/)
  assert.match(queue, /max-height:33%/)
  assert.match(declared('#review-queue'), /overflow:auto/)
  // Its stop control stays while its entries scroll, and a row brought into view is not left under it.
  assert.match(declared('#review-queue .queue-actions'), /position:sticky/)
  assert.match(declared('#project-nav:has(#review-queue:not([hidden]))'), /scroll-padding-bottom:/)
})

test('the reason a ticket is locked wraps in full: a one-line alert never cuts its text', () => {
  const text = flat.filter(({part}) => part.startsWith('#ticket-worktree .wt-row'))
  assert.ok(text.length)
  for (const {part, body} of text) {
    assert.doesNotMatch(body, /text-overflow|overflow:hidden|flex-wrap:nowrap/, part)
    if (/white-space:nowrap/.test(body)) assert.match(part, /> :is\(\.placement-flag,button,strong\)$/, part)
  }
  assert.ok(text.some(({body}) => /overflow-wrap:anywhere/.test(body)))
})
