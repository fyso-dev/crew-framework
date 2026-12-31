import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

import { dashboardSource } from './dashboard-source.mjs'

test('the task branch diff selects a repository and distinguishes local changes from commits', async () => {
  const source = dashboardSource.slice(dashboardSource.indexOf('// task-inspection:start'),dashboardSource.indexOf('// task-inspection:end'))
  const nodes = new Map()
  const element = (tag,text = '',className = '') => ({
    tag,text,className,children:[],
    append(...children) { this.children.push(...children) },
    replaceChildren(...children) { this.children = children },
    setAttribute(name,value) { this[name] = value },
    showModal() { this.open = true },
    close() { this.open = false; this.onclose() },
    all() { return [this,...this.children.flatMap(child => child.all?.() ?? [])] },
  })
  const get = id => {
    if (!nodes.has(id)) nodes.set(id,element(id))
    return nodes.get(id)
  }
  const requests = []
  const committed = {patch:'diff --git a/a.js b/a.js\n-old\n+new\n',truncated:false}
  const repositories = [
    {id:'example/forge',base:'develop',branch:'feature/ETP-6961',status:'ready',committed,
      local:{patch:'+local text',truncated:false,untracked:['new-file.txt']}},
    {id:'example/core',base:'develop',branch:'feature/ETP-6961',status:'ready',
      committed:{patch:'',truncated:false},local:{patch:'',truncated:false,untracked:[]}},
  ]
  const ctx = {
    document:{querySelector:get},element,taskKey:key => key,etendo:true,ticketMenu:{open:false},
    AbortController,AbortSignal,
    fetch:async (path,options) => {
      requests.push({path,method:options.method})
      return {ok:true,json:async () => ({task:'ETP-6961',checkedAt:'2026-12-31T00:00:00Z',repositories})}
    },
  }
  runInNewContext(source + `
    taskInspection = {'ETP-6961':[]};
    repoPlans = {etendo:true};
    renderTaskInspection('ETP-6961');
    showTaskInspection('diff');
  `,ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(requests,[{path:'task-inspection/diff?task=ETP-6961',method:'POST'}])
  assert.equal(get('#inspect-branch-diff').hidden,false)
  assert.equal(get('#task-inspection-title').textContent,'Diff de la rama · ETP-6961')
  const result = get('#task-inspection-result')
  const [repo,view] = result.all().filter(node => node.tag === 'select')
  assert.equal(repo.value,'example/forge')
  assert.equal(view.value,'committed')
  assert.ok(result.all().some(node => node.className === 'branch-diff-added' && node.text === '+new'))

  view.value = 'local'
  view.onchange()
  assert.ok(result.all().some(node => node.text === '+local text'))
  assert.ok(result.all().some(node => node.text === 'new-file.txt'))
  assert.ok(!result.all().some(node => node.text === '+new'))

  repo.value = 'example/core'
  repo.onchange()
  assert.equal(view.value,'committed')
  assert.ok(result.all().some(node => node.text === 'Sin cambios en la rama respecto de la base.'))
})
