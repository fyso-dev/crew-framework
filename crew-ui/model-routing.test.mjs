import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { agentRoute, climbRoute, effortArgs, frontmatterRoute, parseRouting, resolveRoute, routeLabel } from './model-routing.mjs'
import { workflow } from './task-status.mjs'

test('each level of the order wins over the ones below it', () => {
  const levels = [['step',{model:'claude-step',effort:'low'}], ['role',{model:'claude-role',effort:'medium'}],
    ['launchModel','claude-launch'], ['frontmatter',{model:'claude-front',effort:'high'}],
    ['routing',{model:'claude-project',effort:'xhigh'}]]
  const from = start => resolveRoute(Object.fromEntries(levels.slice(start)))
  assert.deepEqual([0,1,2,3,4,5].map(start => from(start).model),
    ['claude-step','claude-role','claude-launch','claude-front','claude-project','sonnet'])
  // A launch names no effort.
  assert.deepEqual([0,1,2,3,4,5].map(start => from(start).effort), ['low','medium','high','high','xhigh',undefined])
  assert.deepEqual(resolveRoute({}), {provider:'claude',model:'sonnet'})
})

test('model and effort are resolved separately', () => {
  assert.deepEqual(resolveRoute({step:{effort:'high'}, role:{model:'opus'}, routing:{model:'haiku',effort:'low'}}),
    {provider:'claude',model:'opus',effort:'high'})
})

test('frontmatter values Crew does not support are skipped', () => {
  assert.deepEqual(frontmatterRoute('---\nname: dev\nmodel: "opus" # strong\neffort: high\n---\nbody'), {model:'opus',effort:'high'})
  assert.deepEqual(frontmatterRoute('---\nmodel: inherit\neffort: max\n---\n'), {})
  assert.deepEqual(frontmatterRoute('model: opus\n'), {})
})

test('a role file gives its route, and a missing one gives none', async t => {
  const workspace = await mkdtemp(join(tmpdir(),'crew-route-'))
  t.after(() => rm(workspace,{recursive:true,force:true}))
  await mkdir(join(workspace,'.crew','agents'),{recursive:true})
  await writeFile(join(workspace,'.crew','agents','developer.md'),'---\nmodel: haiku\n---\nDevelops.\n')
  assert.deepEqual(await agentRoute(workspace,'developer'), {model:'haiku'})
  assert.deepEqual(await agentRoute(workspace,'absent'), {})
})

test('a role is a name or an object with its agent and route', () => {
  assert.deepEqual(parseRouting({dev:{agent:'developer',provider:'claude',effort:'high'},review:'reviewer'},{model:'opus'}),
    {roles:{dev:'developer',review:'reviewer'}, routes:{dev:{provider:'claude',effort:'high'}}, routing:{model:'opus'}})
})

test('an unknown provider, effort, model or key is refused and named', () => {
  for (const [roles,routing,message] of [
    [{dev:{agent:'developer',provider:'openai'}},undefined,/roles\.dev\.provider "openai": supported providers: claude/],
    [{},{effort:'max'},/routing\.effort "max": supported efforts: low, medium, high, xhigh/],
    [{dev:{agent:'developer',model:'gpt'}},undefined,/roles\.dev\.model "gpt"/],
    [{},{agent:'developer'},/routing: unknown option agent/],
    [{dev:{agent:'developer',temperature:1}},undefined,/roles\.dev: unknown option temperature/],
    [{dev:{model:'opus'}},undefined,/roles/],
    [{},'opus',/routing: expected an object/],
  ]) assert.throws(() => parseRouting(roles,routing), message)
})

test('a role ladder is parsed, pinned with its route and climbed one rung at a time', () => {
  const escalate = [{effort:'high'},{model:'opus'}]
  const {routes} = parseRouting({dev:{agent:'developer',effort:'medium',escalate}})
  assert.deepEqual(routes,{dev:{effort:'medium',escalate}})
  const base = resolveRoute({role:routes.dev})
  assert.deepEqual(base,{provider:'claude',model:'sonnet',effort:'medium',escalate})
  const first = climbRoute(base), second = climbRoute(first)
  assert.deepEqual(first,{provider:'claude',model:'sonnet',effort:'high',escalate:[{model:'opus'}]})
  assert.deepEqual(second,{provider:'claude',model:'opus',effort:'high'})
  assert.equal(climbRoute(second),undefined)
  assert.equal(base.effort,'medium','climbing leaves the earlier route as it was')
  assert.deepEqual([routeLabel(base),routeLabel({model:'opus'})],['sonnet · medium','opus'])
})

test('a ladder that is not one to five valid rungs is refused and named', () => {
  const ladder = escalate => () => parseRouting({dev:{agent:'developer',escalate}})
  for (const [escalate,message] of [
    [[],/roles\.dev\.escalate: expected a list of 1 to 5 rungs/],
    [{effort:'high'},/roles\.dev\.escalate: expected a list/],
    [Array(6).fill({effort:'high'}),/roles\.dev\.escalate: expected a list/],
    [[{}],/roles\.dev\.escalate\[0\]: expected provider, model or effort/],
    [['opus'],/roles\.dev\.escalate\[0\]: expected an object/],
    [[{effort:'high'},{effort:'max'}],/roles\.dev\.escalate\[1\]\.effort "max"/],
    [[{provider:'openai'}],/roles\.dev\.escalate\[0\]\.provider "openai"/],
    [[{agent:'developer'}],/roles\.dev\.escalate\[0\]: unknown option agent/],
  ]) assert.throws(ladder(escalate),message)
  assert.throws(() => parseRouting({},{escalate:[{effort:'high'}]}),/routing: unknown option escalate/)
})

test('workflow.json keeps role names apart from their routes', () => {
  const view = workflow({roles:{dev:{agent:'developer',effort:'low'}}, routing:{model:'opus'}})
  assert.deepEqual([view.taskRoles,view.taskRoutes,view.taskRouting],
    [{dev:'developer'},{dev:{effort:'low'}},{model:'opus'}])
  const plain = workflow({roles:{dev:'developer'}})
  assert.deepEqual([Object.hasOwn(plain,'taskRoutes'),Object.hasOwn(plain,'taskRouting')], [false,false])
})

test('no effort adds no argument', () => {
  assert.deepEqual(effortArgs(undefined), [])
  assert.deepEqual(effortArgs('high'), ['--effort','high'])
})
