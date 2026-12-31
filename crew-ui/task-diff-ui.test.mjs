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
  const patch = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js', '+++ b/src/a.js',
    '@@ -12,2 +19,2 @@ function update()', ' old context', '-old', '+new',
    'diff --git a/src/new.js b/src/new.js', 'new file mode 100644',
    '--- /dev/null', '+++ b/src/new.js', '@@ -0,0 +1 @@', '+created',
  ].join('\n')
  const committed = {patch,truncated:false}
  const repositories = [
    {id:'example/forge',base:'develop',branch:'feature/ETP-6961',status:'ready',committed,
      local:{patch:'diff --git a/src/a.js b/src/a.js\n@@ -1 +1 @@\n-old\n+local text',truncated:false,untracked:['new-file.txt']}},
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
  const repo = result.all().find(node => node.tag === 'select')
  const mode = name => result.all().find(node => node.tag === 'button' && node.text === name)
  const files = () => result.all().filter(node => node.className === 'branch-diff-file')
  assert.equal(repo.value,'example/forge')
  assert.equal(mode('Commits de la rama')['aria-pressed'],'true')
  assert.equal(files().length,2)
  assert.ok(files()[0].all().some(node => node.tag === 'code' && node.text === 'src/a.js'))
  const row = kind => files()[0].all().find(node => node.className === 'branch-diff-line branch-diff-' + kind)
  assert.deepEqual(row('context').children.map(node => node.text),['12','19','','old context'])
  assert.deepEqual(row('removed').children.map(node => node.text),['13','','−','old'])
  assert.deepEqual(row('added').children.map(node => node.text),['','20','+','new'])
  assert.ok(files()[1].all().some(node => node.tag === 'code' && node.text === 'src/new.js'))

  mode('Sin commit').onclick()
  assert.equal(mode('Sin commit')['aria-pressed'],'true')
  assert.equal(files().length,1)
  assert.ok(result.all().some(node => node.text === 'local text'))
  assert.ok(result.all().some(node => node.text === 'new-file.txt'))
  assert.ok(!result.all().some(node => node.text === 'new'))

  repo.value = 'example/core'
  repo.onchange()
  assert.equal(mode('Commits de la rama')['aria-pressed'],'true')
  assert.ok(result.all().some(node => node.text === 'Sin cambios en la rama respecto de la base.'))
})
