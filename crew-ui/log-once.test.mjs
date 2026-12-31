import assert from 'node:assert/strict'
import test from 'node:test'
import {fallback, logOnce} from './log-once.mjs'

const lines = t => {
  const mock = t.mock.method(console, 'error', () => {})
  return () => mock.mock.calls.map(call => call.arguments.join(' '))
}
const failure = (code, message = 'failed') => Object.assign(Error(message), {code})

test('one line per scope and code', t => {
  const output = lines(t)
  logOnce('repeat', failure('EACCES'))
  logOnce('repeat', failure('EACCES'))
  logOnce('repeat', failure('EPERM'))
  logOnce('other scope', failure('EACCES'))
  assert.deepEqual(output(), ['Crew: repeat: EACCES', 'Crew: repeat: EPERM', 'Crew: other scope: EACCES'])
})

test('a missing file and a shutdown stay silent', t => {
  const output = lines(t)
  logOnce('absent', failure('ENOENT'))
  logOnce('absent', failure('ENOTDIR'))
  logOnce('stopped', Object.assign(Error('aborted'), {name:'AbortError', code:'ABORT_ERR'}))
  assert.deepEqual(output(), [])
})

test('credentials and file content stay out of the line', t => {
  const output = lines(t)
  const token = 'ghp_' + 'a'.repeat(36)
  logOnce('secret', Error(`request with ${token} failed\nsecond line`))
  let parse
  try { JSON.parse('{"private":value}') } catch (error) { parse = error }
  logOnce('parse', parse)
  assert.equal(output().length, 2)
  assert.doesNotMatch(output().join('\n'), /ghp_|private|second line/)
  assert.equal(output()[1], 'Crew: parse: invalid JSON')
})

test('any rejected value is accepted and fallback returns the default', async t => {
  lines(t)
  for (const value of [undefined, null, 'text', 3, {get code() { throw Error('no') }}]) logOnce('odd', value)
  assert.deepEqual(await Promise.reject(failure('EIO')).catch(fallback('default', [])), [])
})
