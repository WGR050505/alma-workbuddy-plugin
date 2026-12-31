/**
 * Pick the one official badge a model should show right now.
 *
 * The engine keeps the upstream promotion feed unresolved on each model; the
 * badge is a function of the clock, so it is resolved when the list is built
 * rather than frozen when the roster was fetched. The ordering and window
 * rules mirror the DSH plugin's promo selector.
 */
export interface PromoWindow { start: unknown; end: unknown }
export interface PromoSchedule {
  timezone?: unknown
  validFrom?: unknown
  validUntil?: unknown
  daily?: readonly PromoWindow[]
  dailyUnusable?: boolean
}
export interface Promo {
  source?: string
  priority?: number
  schedule?: PromoSchedule
  badge?: { label?: unknown; display?: unknown }
}
function clockMinutes(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) return undefined
  const hours = Number(match[1]), minutes = Number(match[2])
  if (minutes > 59 || hours > 24) return undefined
  return hours === 24 ? (minutes === 0 ? 1440 : undefined) : hours * 60 + minutes
}
function zonedMinutes(nowMs: number, zone: unknown): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: typeof zone === 'string' ? zone : 'UTC',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
    const hour = Number(parts.find(part => part.type === 'hour')?.value ?? '0')
    const minute = Number(parts.find(part => part.type === 'minute')?.value ?? '0')
    return hour * 60 + minute
  } catch { return 0 }
}
function withinAbsolute(promo: Promo, now: number): boolean {
  const schedule = promo.schedule
  if (!schedule) return true
  if (typeof schedule.validFrom === 'number' && now < schedule.validFrom) return false
  if (typeof schedule.validUntil === 'number' && now >= schedule.validUntil) return false
  return true
}
function withinDaily(promo: Promo, now: number): boolean {
  const schedule = promo.schedule
  if (!schedule) return true
  if (schedule.dailyUnusable === true) return false
  if (!Array.isArray(schedule.daily) || schedule.daily.length === 0) return true
  const current = zonedMinutes(now, schedule.timezone)
  return schedule.daily.some(window => {
    const start = clockMinutes(window.start), end = clockMinutes(window.end)
    if (start === undefined || end === undefined) return false
    if (start === end) return true
    if (end > start) return current >= start && current < end
    return current >= start || current < end
  })
}
export function selectPromoBadge(promos: readonly Promo[] | undefined, nowMs: number): Promo | undefined {
  if (!Array.isArray(promos) || promos.length === 0) return undefined
  const sorted = [...promos].sort((left, right) =>
    (right.priority ?? 0) - (left.priority ?? 0)
    || (left.source === right.source ? 0 : left.source === 'promotion' ? -1 : 1))
  const running = sorted.find(promo => promo.schedule !== undefined && withinAbsolute(promo, nowMs) && withinDaily(promo, nowMs))
  if (running) return running
  return sorted.find(promo =>
    promo.badge?.display !== 'activeOnly'
    && withinAbsolute(promo, nowMs)
    && promo.schedule?.dailyUnusable !== true)
}
export function promoLabel(promos: readonly Promo[] | undefined, nowMs: number): string | undefined {
  const label = selectPromoBadge(promos, nowMs)?.badge?.label
  return typeof label === 'string' && label.trim() !== '' ? label.trim() : undefined
}
