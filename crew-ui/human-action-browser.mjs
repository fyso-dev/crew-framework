import {createHash,randomBytes} from 'node:crypto'
import {lstatSync} from 'node:fs'
import {IncomingMessage} from 'node:http'
import {markersPresent} from './human-action-guard.mjs'
import {loopbackPeerUid,sameLoopbackOwner} from './human-action-peer.mjs'
import {currentActor,storeRoot} from './human-action-store.mjs'
import {identityOf,localPeer,originFor} from './request-boundary.mjs'

const duration = 2 * 60 * 60_000
const sessions = new Map()
const bytes = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
const digest = value => createHash('sha256').update(value).digest('hex')
const cookieName = ({workspace,origin}) => 'crew-owner-' + digest(workspace + '\0' + origin).slice(0,16)
const owner = context => {
  try {
    storeRoot(context.workspace,context.state)
    const actor = currentActor()
    return actor.uid !== null && lstatSync(context.workspace).uid === actor.uid && lstatSync(context.state).uid === actor.uid ? actor : null
  } catch { return null }
}

// A loopback peer, or a hosted person on a server where browser approvals are enabled.
const loopback = req => req instanceof IncomingMessage && !markersPresent().length &&
  localPeer(req) && identityOf(req)?.approvals !== false
const single = (req,name) => req.headersDistinct[name]?.length === 1

/** One ephemeral cookie minted only for a document navigation at the project's origin, bound to the hosted person if any. */
export async function issueHumanBrowserSession(context, path) {
  const {req,workspace,state,origin} = context
  if (req.method !== 'GET' || !loopback(req) || origin !== originFor(req,req.headers.host) || !single(req,'host') ||
      !single(req,'sec-fetch-mode') || req.headers['sec-fetch-mode'] !== 'navigate' ||
      !single(req,'sec-fetch-dest') || req.headers['sec-fetch-dest'] !== 'document' ||
      !single(req,'sec-fetch-site') || !['none','same-origin'].includes(req.headers['sec-fetch-site']) ||
      !String(req.headers.accept ?? '').includes('text/html')) return undefined
  const actor = owner(context)
  const person = identityOf(req)?.user ?? null
  // Hosted requests arrive on a socket that only this user can open, which replaces the TCP peer check.
  if (!actor || (person === null && !sameLoopbackOwner(await loopbackPeerUid(req.socket),actor.uid)) || req.socket.destroyed) return undefined
  for (const [key,session] of sessions) if (session.expiresAt <= Date.now()) sessions.delete(key)
  while (sessions.size >= 128) sessions.delete(sessions.keys().next().value)
  const token = randomBytes(32).toString('base64url')
  sessions.set(digest(token),{workspace,state,origin,actor,person,expiresAt:Date.now()+duration})
  const secure = person !== null && origin.startsWith('https:') ? '; Secure' : ''
  return `${cookieName(context)}=${token}; Max-Age=${duration/1000}; Path=${path}; HttpOnly; SameSite=Strict${secure}`
}

export function authenticateHumanBrowser(context) {
  const {req,workspace,state,origin} = context
  if (!loopback(req) || req.headers['sec-fetch-site'] !== 'same-origin' ||
      !single(req,'sec-fetch-mode') || !['cors','same-origin'].includes(req.headers['sec-fetch-mode']) ||
      !single(req,'sec-fetch-dest') || req.headers['sec-fetch-dest'] !== 'empty' ||
      req.headersDistinct.cookie?.length !== 1) return null
  const name = cookieName(context) + '='
  const values = req.headers.cookie.split(';').map(item => item.trim()).filter(item => item.startsWith(name))
  const token = values.length === 1 ? values[0].slice(name.length) : null
  if (!bytes(token)) return null
  const key = digest(token)
  const session = sessions.get(key)
  if (!session || session.expiresAt <= Date.now() || session.workspace !== workspace || session.state !== state || session.origin !== origin ||
      session.person !== (identityOf(req)?.user ?? null))
    return null
  const actor = owner(context)
  return actor?.uid === session.actor.uid && actor.user === session.actor.user ? {digest:key} : null
}
