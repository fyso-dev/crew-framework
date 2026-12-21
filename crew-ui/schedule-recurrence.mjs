// Fixed-offset calendar schedules. Calendar dates in this module are never parsed in the host timezone.
import { createHash } from 'node:crypto'

const dayMs = 86400000
const intervals = {daily:dayMs, weekly:7 * dayMs}
const zoneOf = at => at.match(/(?:Z|[+-]\d\d:\d\d)$/)[0]

export function normalizeRecurrence(at, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['frequency', 'until'].includes(key)) ||
      typeof value.frequency !== 'string' || !Object.hasOwn(intervals, value.frequency) || typeof value.until !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value.until))
    throw Error('Expected recurrence with frequency daily or weekly and an inclusive YYYY-MM-DD end date')
  const {frequency, until} = value
  const midnight = Date.parse(until + 'T00:00:00Z')
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== until || until < at.slice(0, 10))
    throw Error('Recurrence end must be a real calendar date on or after the first run')
  return {frequency, until}
}

export function recurrenceWindow(job) {
  const zone = zoneOf(job.at)
  return {zone, intervalMs:intervals[job.recurrence.frequency], endMs:Date.parse(job.recurrence.until + 'T00:00:00' + zone) + dayMs}
}

export function occurrenceTime(dueMs, zone) {
  const offsetMs = Date.parse('2000-01-01T00:00:00Z') - Date.parse('2000-01-01T00:00:00' + zone)
  return new Date(dueMs + offsetMs).toISOString().slice(0, -1) + zone
}

export function occurrenceId(seriesId, dueMs) {
  const hex = createHash('sha256').update(seriesId + '/' + dueMs).digest('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), '5' + hex.slice(13, 16), '8' + hex.slice(17, 20), hex.slice(20, 32)].join('-')
}
