// Type, color and control rules of the dashboard style block.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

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

test('text and status pairs reach AA contrast', () => {
  for (const [text, back] of [['mute','track'],['mute','bg'],['mute','surface'],['mute','accent-tint'],['body','track'],
    ['accent-hover','accent-soft'],['accent','surface'],['ok','ok-bg'],['warn','warn-bg'],['down','down-bg']])
    assert.ok(contrast(token(text), token(back)) >= 4.5, text + ' on ' + back)
})

test('placeholders and disabled fields keep readable text', () => {
  assert.doesNotMatch(css, /::placeholder\s*\{[^}]*opacity:\.\d/)
  assert.doesNotMatch(css, /:is\(input,select,textarea\):disabled\s*\{[^}]*opacity:\.\d/)
})

test('buttons are 32 px, 28 px compact and 44 px on touch', () => {
  for (const button of ['button.pill', '.thread-link', '.thread-back']) {
    assert.match(declared(button), /min-height:32px/, button)
    assert.match(declared(button), /border-radius:var\(--fy-r2\)/, button)
    assert.match(declared(button, touch), /min-height:44px/, button + ' touch')
  }
  assert.match(declared('button.pill.sm'), /min-height:28px/)
  assert.match(declared('button.pill.sm', touch), /min-height:44px/)
  assert.match(declared('button.pill.danger'), /color:var\(--fy-down\)/)
  assert.match(declared('button.pill.ghost'), /background:transparent/)
  // Nothing may shrink or enlarge them again from a view-specific rule.
  for (const {selector, body} of rules(css)) {
    if (!/(#session-controls|#task-queue-controls|#personal-note)\b.*\bbutton$/.test(selector)) continue
    assert.doesNotMatch(body, /(min-)?height:|font-size:|padding:/, selector)
  }
})

test('disclosures outside cards share one chevron', () => {
  for (const scope of ['.task-header','#narrative-pane','#thread-pane','#operator-chat','#review-queue','#archived-sessions']) {
    const hidden = rules(css).filter(rule => /summary::-webkit-details-marker$/.test(rule.selector) && rule.selector.includes(scope))
    assert.ok(hidden.some(rule => /display:none/.test(rule.body)), scope + ' native marker')
    const chevron = rules(css).filter(rule => /summary::before$/.test(rule.selector) && rule.selector.includes(scope))
    assert.equal(chevron.filter(rule => /border-width:0 1\.5px 1\.5px 0/.test(rule.body)).length, 1, scope + ' chevron')
  }
})

test('drop shadows are only on menus, dialogs and the floating button', () => {
  for (const {selector, body} of rules(css)) for (const shadow of values(body, 'box-shadow')) {
    // Rings and side bars have no offset-and-blur; they are not elevation.
    if (shadow === 'none' || /^(inset |0 0 0 )/.test(shadow)) continue
    assert.match(selector, /\.project-popover|#start-session|#board-confirm|\.jump-latest/, shadow)
  }
})
