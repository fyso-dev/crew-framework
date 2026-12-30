import assert from 'node:assert/strict'
import test from 'node:test'
import { presentCatalog } from './catalog-presenter.mjs'

const last = '2026-12-15T12:00:00Z'
const lifecycle = {sessions:3, schema:1, starts:4, passed:2, failed:1, last,
  measured:2, tokens:5101, protected:true, overlap:'qa', status:'review'}
const agent = (name, status, text = '') => ({
  group:'agents', name, path:'agents/' + name + '.md', text,
  lifecycle:{sessions:0, starts:0, passed:0, failed:0, status},
})
const lead = {
  ...agent('alex', 'review', '---\ndescription: "Coordina entregas"\n---\n# Alex'),
  lifecycle, modified:last,
}
const knowledge = {group:'knowledge', name:'ops', path:'knowledge/ops.md', text:'# Operación\nManual'}
const localTool = {group:'tools', name:'check', path:'tools/check'}
const items = [
  lead, agent('workflow', 'dormant', 'Guía para inventario'), agent('qa', 'active'),
  agent('vigia-ui', 'dormant'), agent('token-saver', 'specialist'),
  {group:'skills', name:'deploy', path:'skills/deploy/SKILL.md', text:'description: Publica paquetes'},
  localTool, knowledge,
]
const present = options => presentCatalog({
  items, events:[], purpose:'Entregar con evidencia', group:'agents', query:'', role:'',
  etendo:false, clock:{format:date => date.toISOString()}, ...options,
})

test('catalog filters preserve discoverability, grouping and group-specific empty states', () => {
  const cases = [
    [{group:'invalid'}, ['alex', 'qa', 'token-saver'], ['workflow', 'vigia-ui'], 'agents'],
    [{role:'active'}, ['qa'], [], 'agents'],
    [{query:'  InVentario ', role:'active'}, [], ['workflow'], 'agents'],
    [{query:'ALE'}, ['alex'], [], 'agents'],
    [{group:'skills', query:'PAQUETES', role:'active'}, ['deploy'], [], 'skills'],
    [{group:'knowledge'}, ['ops'], [], 'knowledge'],
    [{query:'missing'}, [], [], 'agents', 'No encontré nada con ese filtro.'],
    [{group:'tools', query:'missing'}, [], [], 'tools'],
  ]
  for (const [input, entries, sleepers, group, empty = ''] of cases) {
    const model = present(input)
    assert.deepEqual(model.entries.map(card => card.name), entries, JSON.stringify(input))
    assert.deepEqual(model.sleepers.map(card => card.name), sleepers)
    assert.deepEqual(model.groups.filter(tab => tab.selected).map(tab => tab.key), [group])
    assert.equal(model.showRoles, group === 'agents')
    assert.equal(model.empty, empty)
    assert.equal(model.noTools, '')
    assert.equal(model.toolsHeading, group === 'tools' ? 'Herramientas usadas en las sesiones recientes' : '')
    assert.equal(model.sleepTitle, sleepers.length ? 'Durmiendo' : '')
    const hint = '. Se despiertan cuando un ticket los necesita.'
    assert.equal(model.sleepHint, ['', '1 agente sin actividad todavía' + hint, '2 agentes sin actividad todavía' + hint][sleepers.length])
  }

  const model = present({query:'inventario'})
  assert.equal(model.purpose, 'Entregar con evidencia')
  assert.deepEqual(model.groups.map(tab => tab.label), [
    'Agentes · 5', 'Skills · 1', 'Herramientas · 1 locales · 0 observadas', 'Conocimiento · 1',
  ])
  assert.deepEqual(model.roles, [
    {value:'', label:'Todos'}, {value:'active', label:'Activo · 1'},
    {value:'specialist', label:'Especialista · 1'}, {value:'dormant', label:'Dormido · 2'},
    {value:'review', label:'Revisar solapamiento · 1'},
  ])
})

test('cards preserve source text, display fields and regular versus Etendo activity', () => {
  for (const [etendo, sessions] of [
    [false, 'Sesiones recientes con actividad · 3'],
    [true, 'Sesiones con rol · Etendo AI 2 · Schema Forge 1'],
  ]) {
    const [card, qa] = present({etendo}).entries
    const date = new Date(last)
    assert.deepEqual(card, {
      path:'agents/alex.md', name:'alex', title:'alex', description:'Coordina entregas',
      avatar:true, badge:'Revisar solapamiento', tone:'warn', protected:true,
      sessions:'3', results:'2 ok · 1 fallas', last:date.toLocaleDateString('es-AR', {day:'numeric', month:'short'}),
      references:'0 referencias recientes', meta:'.crew/agents/alex.md · ' + last.replace('Z', '.000Z'),
      paragraphs:[
        'Revisar solapamiento · Último uso ' + date.toLocaleDateString('es-AR'),
        sessions,
        'Crew · 4 inicios · 2 comandos correctos · 1 fallidos',
        'Promedio de tokens registrados por sesión · 2.551 (2 sesiones medidas)',
        'Función protegida. Mantener disponible.',
        'Comparar con qa antes de considerar una consolidación.',
      ],
      link:null, text:lead.text,
    })
    assert.equal(qa.results, 'sin medir')
    assert.equal(qa.last, 'sin uso')
    assert.equal(qa.paragraphs[3], 'Consumo por sesión sin datos suficientes')
  }
  const [doc] = present({group:'knowledge'}).entries
  assert.deepEqual(doc, {
    path:knowledge.path, name:'ops', title:'Operación', description:'', avatar:false, badge:'',
    tone:'', protected:false, sessions:'', results:'', last:'', references:'',
    meta:'.crew/knowledge/ops.md', paragraphs:[], link:null, text:knowledge.text,
  })
})

test('tool events count actions and distinct file references in feed order', () => {
  const ref = '.crew/' + lead.path
  const events = [
    {type:'tool', action:'Write', crew:[ref, '/project/' + ref, ref, '.crew/' + knowledge.path], session:'Old', agent:'qa', sessionId:'old', time:20},
    {type:'tool', action:'Read', crew:['/project/' + ref], session:'ÉP & 1', agent:'alex', sessionId:'run/#=+', time:10},
    {type:'tool', action:'Read', crew:[ref]},
    {type:'tool', action:'Bash', crew:['other/' + lead.path]},
    {type:'message', action:'Write', crew:[ref], sessionId:'ignored'},
  ]
  const [card] = present({events}).entries
  assert.equal(card.references, '3 referencias recientes')
  assert.deepEqual(card.link, {
    label:'Última referencia · ÉP & 1 · alex', href:'#ticket=%C3%89P+%26+1&session=run%2F%23%3D%2B',
  })
  assert.equal(present({events, group:'knowledge'}).entries[0].link.href, '#ticket=Old&session=old')
  const tools = present({events, group:'tools', items:[]})
  assert.equal(tools.groups.find(tab => tab.key === 'tools').label, 'Herramientas · 0 locales · 3 observadas')
  assert.equal(tools.noTools, 'Sin herramientas locales en .crew/tools.')
  assert.deepEqual(tools.tools, ['Read · 2 llamadas', 'Write · 1 llamadas', 'Bash · 1 llamadas'])
  assert.deepEqual(present({events, group:'tools', query:'READ'}).tools, ['Read · 2 llamadas'])
})
