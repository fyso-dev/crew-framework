import {auditText,readEntries} from './human-action-store.mjs'
import {applyState,publicCreatedBy} from './human-action-view.mjs'
import {operatorDecisionOrigins} from './operator-jobs.mjs'
import {groupedTaskView,identityPattern,uuidPattern} from './operator.mjs'

export const decisionListPath = '/human-actions/decisions'

export function decisionListSelector(url) {
  const [path,query] = url.split('?',2)
  if (path !== decisionListPath || url.indexOf('?') !== url.lastIndexOf('?')) return null
  const pairs = [...new URLSearchParams(query)]
  if (pairs.length !== 1) return null
  const [[name,value]] = pairs
  if (name === 'task' && identityPattern.test(value) && !Object.hasOwn(Object.prototype,value)) return {name,value}
  if (['session','thread'].includes(name) && uuidPattern.test(value)) return {name,value}
  return null
}

function publicDecision({record,steps}) {
  const {decision,actor,at,reason} = steps.decision
  const note = record.kind === 'manual' && decision === 'approved' ? steps.final?.result.note : undefined
  return {id:record.id,task:record.task,title:auditText(record.title,120),kind:record.kind,
    createdBy:publicCreatedBy(record.createdBy),decision,actor:{user:auditText(actor.user,254),uid:actor.uid},at,status:record.status,
    ...(applyState(record) === 'applied' ? {applied:true} : {}),
    ...(note ? {note:auditText(note,500)} : {}), ...(decision === 'rejected' && reason ? {reason:auditText(reason,500)} : {}),
    ...(steps.final ? {finishedAt:steps.final.at} : {})}
}

const legacyOperator = ({role,threadId,sessionId,session}) =>
  role === 'operator' && !threadId && uuidPattern.test(sessionId ?? session)

export async function listHumanActionDecisions({workspace,state},{name,value}) {
  const decisions = readEntries({workspace,state}).entries.filter(entry => entry.steps.decision)
  let matching
  if (name === 'task') {
    const {taskKeys} = await groupedTaskView(state,[value,...decisions.map(({record}) => record.task)])
    matching = decisions.filter(({record}) => taskKeys[record.task] === taskKeys[value])
  } else if (name === 'session') {
    matching = decisions.filter(({record}) => record.createdBy.sessionId === value)
  } else {
    const legacy = decisions.some(({record}) => legacyOperator(record.createdBy))
      ? await operatorDecisionOrigins({workspace,state,thread:value}).catch(() => new Set()) : new Set()
    matching = decisions.filter(({record:{createdBy:author}}) => author.threadId === value ||
      (legacyOperator(author) && legacy.has(author.sessionId ?? author.session)))
  }
  return matching.map(publicDecision).sort((left,right) => Date.parse(left.at) - Date.parse(right.at) || left.id.localeCompare(right.id))
}
