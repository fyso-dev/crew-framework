import assert from 'node:assert/strict'
import {test} from 'node:test'
import {linuxLoopbackPeerUid,macLoopbackPeerUid,sameLoopbackOwner} from './human-action-peer.mjs'

const socket = {localPort:8080,remotePort:41000}

test('the macOS result binds the client UID to the directed tuple',() => {
  const source = [
    'p1','u501','n127.0.0.1:8080->127.0.0.1:41000',
    'p2','u502','n127.0.0.1:41000->127.0.0.1:8080',
    'p3','u503','n127.0.0.1:41001->127.0.0.1:8080'
  ].join('\n')
  const uid = macLoopbackPeerUid(source,socket)
  assert.equal(uid,502)
  assert.equal(sameLoopbackOwner(uid,501),false)
  assert.equal(sameLoopbackOwner(uid,502),true)
  assert.equal(macLoopbackPeerUid(source+'\np4\nn127.0.0.1:41000->127.0.0.1:8080',socket),null)
})

test('Linux checks established IPv4 and IPv4-mapped client tuples and rejects ambiguity',() => {
  const address = '0100007F', mapped = '0000000000000000FFFF00000100007F'
  const row = (family,local,remote,uid,status = '01') =>
    `0: ${family}:${local} ${family}:${remote} ${status} 00000000:00000000 00:00000000 00000000 ${uid} 0 123`
  const reciprocal = row(address,'1F90','A028',1000)
  const closed = row(address,'A028','1F90',1000,'06')
  assert.equal(linuxLoopbackPeerUid([reciprocal,closed],socket),null)
  assert.equal(linuxLoopbackPeerUid([reciprocal,row(mapped,'A028','1F90',1001)],socket),1001)
  assert.equal(linuxLoopbackPeerUid([row(address,'A028','1F90',1000),row(mapped,'A028','1F90',1001)],socket),null)
})
