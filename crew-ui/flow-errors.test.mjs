import assert from 'node:assert/strict'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'

import {errorCause, logError, transientError} from './flow-errors.mjs'

const coded = (code, extra = {}) => Object.assign(Error(code + ': failed'),{code,...extra})

test('only errors that may pass are transient',() => {
  for (const error of [coded('EMFILE'),coded('EIO'),coded('busy'),coded('unavailable'),
    Object.assign(Error('killed'),{killed:true,code:null}),Error('wrapped',{cause:coded('EAGAIN')})])
    assert.equal(transientError(error),true,error.message)
  for (const error of [Error('Invalid flow data'),coded('ENOENT'),coded('EACCES'),coded('dagu_conflict'),
    Object.assign(Error('too much output'),{killed:true,code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'}),undefined])
    assert.equal(transientError(error),false,error?.message)
})

test('the cause is one redacted line without local paths or a stack',() => {
  const workspace = join(homedir(),'projects','app')
  const cause = errorCause(Error('Cannot open ' + join(workspace,'.crew','x') + '\n and ' + join(homedir(),'y') +
    ' token=abc123secret'),workspace)
  assert.equal(cause,'Cannot open ./.crew/x and ~/y token=[oculto]')
  assert.equal(errorCause(coded('EMFILE'),workspace),'EMFILE: failed')
  assert.equal(errorCause(Object.assign(Error('refused'),{code:'busy'}),workspace),'busy: refused')
  assert.equal(errorCause(Error('x'.repeat(900)),workspace).length,500)
})

test('the log carries message and stack, redacted',t => {
  const logged = t.mock.method(console,'error',() => {})
  logError('could not check',Error('password=hunter22 was refused',{cause:coded('EIO')}))
  const [[line]] = logged.mock.calls.map(call => call.arguments)
  assert.match(line,/^Crew: could not check: Error: password=\[oculto\] was refused\n\s+at /)
  assert.match(line,/Caused by: Error: EIO: failed/)
  assert.doesNotMatch(line,/hunter22/)
})
