/**
 * The `created` date window. The picker and the Library URL hold local calendar days (`YYYY-MM-DD`).
 * The server gets offset-aware datetimes for the same days, so a day is the user's day, not UTC's.
 */

/** Both ends are local calendar days, inclusive. An empty string leaves that end open. */
export type CreatedWindow = { from: string; to: string }

export const CREATED_PRESETS = ['today', 'last7', 'last30', 'thisMonth', 'allTime'] as const
export type CreatedPreset = (typeof CREATED_PRESETS)[number]

export const NO_CREATED_WINDOW: CreatedWindow = { from: '', to: '' }

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function pad(value: number): string {
  return String(value).padStart(2, '0')
}

/** Year, month (1-12) and day of a `YYYY-MM-DD` text that is a real calendar day, or undefined. */
function dayParts(value: string): [number, number, number] | undefined {
  const match = DAY_PATTERN.exec(value)
  if (!match) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const check = new Date(Date.UTC(year, month - 1, day))
  const real = check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
  return real ? [year, month, day] : undefined
}

export function isCalendarDay(value: string): boolean {
  return dayParts(value) !== undefined
}

/** The local calendar day of a date, as `YYYY-MM-DD`. */
export function localDayOf(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** The local calendar day of a server timestamp. A bare `YYYY-MM-DD` is already a day and is returned as it is. */
export function localDayOfTimestamp(timestamp: string): string {
  return isCalendarDay(timestamp) ? timestamp : localDayOf(new Date(timestamp))
}

/** Whether both ends are set and `from` falls after `to`. */
export function isInvertedWindow(window: CreatedWindow): boolean {
  return window.from !== '' && window.to !== '' && window.from > window.to
}

/**
 * The window in the `from` and `to` URL parameters. A value that is not a calendar day is ignored, and an
 * inverted pair is ignored as a whole, so the Library never sends a window the server would reject.
 */
export function createdWindowFromSearch(params: URLSearchParams): CreatedWindow {
  const from = params.get('from') ?? ''
  const to = params.get('to') ?? ''
  const window: CreatedWindow = {
    from: isCalendarDay(from) ? from : '',
    to: isCalendarDay(to) ? to : '',
  }
  return isInvertedWindow(window) ? NO_CREATED_WINDOW : window
}

/** The window a quick preset sets, counted from the local day of `now`. `allTime` opens both ends. */
export function presetWindow(preset: CreatedPreset, now: Date): CreatedWindow {
  const today = localDayOf(now)
  switch (preset) {
    case 'today':
      return { from: today, to: today }
    case 'last7':
      return { from: localDayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)), to: today }
    case 'last30':
      return { from: localDayOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29)), to: today }
    case 'thisMonth':
      return { from: localDayOf(new Date(now.getFullYear(), now.getMonth(), 1)), to: today }
    case 'allTime':
      return NO_CREATED_WINDOW
  }
}

/** UTC offset of the local zone at a wall-clock time, as `+HH:MM` / `-HH:MM`. */
function offsetText(day: [number, number, number], hour: number, minute: number, second: number, millisecond: number): string {
  const [year, month, date] = day
  const minutesEast = -new Date(year, month - 1, date, hour, minute, second, millisecond).getTimezoneOffset()
  const sign = minutesEast < 0 ? '-' : '+'
  const magnitude = Math.abs(minutesEast)
  return `${sign}${pad(Math.floor(magnitude / 60))}:${pad(magnitude % 60)}`
}

/**
 * The first (`start`) or last (`end`) instant of a local calendar day as an offset-aware ISO datetime. The offset is the
 * local zone's at that instant, so a daylight-saving day still starts and ends on the user's clock.
 */
export function dayBoundaryIso(day: string, edge: 'start' | 'end'): string {
  const parts = requireDayParts(day)
  if (edge === 'start') return `${day}T00:00:00${offsetText(parts, 0, 0, 0, 0)}`
  return `${day}T23:59:59.999999${offsetText(parts, 23, 59, 59, 999)}`
}

/** `1 Dec – 10 Dec 2026`, or `from 1 Dec 2026` / `until 10 Dec 2026` for an open end. The chip adds the word `Created`. */
export function formatCreatedSummary(window: CreatedWindow): string {
  if (window.from === '') return `until ${dayLabel(window.to)}`
  if (window.to === '') return `from ${dayLabel(window.from)}`
  if (window.from === window.to) return dayLabel(window.from)
  const [fromYear, fromMonth, fromDay] = requireDayParts(window.from)
  const [toYear, toMonth, toDay] = requireDayParts(window.to)
  const start = `${fromDay} ${MONTH_NAMES[fromMonth - 1]}`
  const end = `${toDay} ${MONTH_NAMES[toMonth - 1]} ${toYear}`
  return fromYear === toYear ? `${start} – ${end}` : `${start} ${fromYear} – ${end}`
}

function requireDayParts(day: string): [number, number, number] {
  const parts = dayParts(day)
  if (!parts) throw new RangeError(`Not a calendar day: ${day}`)
  return parts
}

function dayLabel(day: string): string {
  const [year, month, date] = requireDayParts(day)
  return `${date} ${MONTH_NAMES[month - 1]} ${year}`
}
