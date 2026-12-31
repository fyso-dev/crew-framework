// The interface speaks neutral Spanish. Rioplatense forms are easy to type by habit, so they are listed here.
import assert from 'node:assert/strict'
import {readdir, readFile} from 'node:fs/promises'
import {test} from 'node:test'
import {dashboardSource} from './dashboard-source.mjs'

// Voseo present and imperative forms, with and without a pronoun attached, and regional words. The list is closed
// on purpose: a rule over every word ending in a stressed vowel would catch "está", "será" or "además".
const words = [
  'vos sos tenés podés querés sabés hacés decís venís escribís seguís debés',
  'abrí acotá actualizá agregá alineá ampliá andá anotá apretá archivá armá arrastrá borrá buscá cambiá cancelá cargá',
  'cerrá compará completá comprobá confirmá conservá consultá contá copiá corré creá cubrí decí dejá descargá detené',
  'ejecutá elegí empezá enviá escribí esperá extraé guardá hacé indicá ingresá intentá leé limitá listá localizá',
  'mandá mantené marcá medí mirá mostrá pedí poné preservá probá pulsá quitá recargá recuperá referenciá registrá',
  'reintentá repasá resolvé respondé restaurá resumí revisá seguí seleccioná separá solicitá soltá subí terminá tocá',
  'traé ubicá usá vení verificá volvé',
  'abrilo acordate archivala borralo contame copiala decime dejalo dejame explicame fijate guardalo hacelo mandame',
  'pasame pedile ponete revisalo sumate verificalo',
  'corregí decidí definí validá vinculá prepará continuá pegá',
  'pegalo copialo',
  'acá recién planilla',
].join(' ').split(' ')
// "Elegí" or "escribí" are also the first person in the past. What people and agents write is data the page shows, not
// text of the interface, and is never read here: only the files of the interface are.
// Letters on both sides, so that "elegía", "usábamos" or "vosotros" are not read as a form of the list.
const voseo = new RegExp('(?<![\\p{L}\\p{N}_])(' + words.join('|') + ')(?![\\p{L}\\p{N}_])', 'giu')
const found = text => [...text.matchAll(voseo)].map(match => match[1].toLowerCase())

test('the interface has no rioplatense forms', async () => {
  const files = (await readdir(new URL('.', import.meta.url)))
    .filter(name => name === 'index.html' || name.endsWith('.mjs') && !name.endsWith('.test.mjs'))
  assert.ok(files.length > 20)
  const hits = []
  for (const name of files) {
    const lines = (name === 'index.html' ? dashboardSource : await readFile(new URL(name, import.meta.url), 'utf8')).split('\n')
    lines.forEach((line, index) => {
      for (const word of found(line)) hits.push(name + ':' + (index + 1) + ' ' + word)
    })
  }
  assert.deepEqual(hits, [])
})

test('the check reads whole words, in any case, and leaves neutral ones alone', () => {
  assert.deepEqual(found('Elegí un rol. ¿Querés seguir ACÁ? Verificalo, vos.'), ['elegí', 'querés', 'acá', 'verificalo', 'vos'])
  assert.deepEqual(found('está, estás, será, además, elegía, elegimos, Elige, verifícalo, vosotros, preservación'), [])
})
