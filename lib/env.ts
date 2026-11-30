/** Central env access. Throws only when a value is actually needed at runtime. */

export function required(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`Missing required env var: ${name}`)
  return v
}

export function optional(name: string, fallback = ''): string {
  return process.env[name] ?? fallback
}

/** Public base URL of the deployment, e.g. https://hearth.vercel.app (no trailing slash). */
export function appUrl(): string {
  const explicit = process.env.APP_URL
  if (explicit) return explicit.replace(/\/$/, '')
  const vercel = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? process.env.VERCEL_URL
  if (vercel) return `https://${vercel}`
  return 'http://localhost:3000'
}

/** Parse a comma or space separated list (of addresses, say) into a Set of strings. */
export function idSet(name: string): Set<string> {
  return new Set(
    (process.env[name] ?? '')
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  )
}

const DEFAULT_TIMEZONE = 'Australia/Melbourne'
let zoneChecked: { value: string; zone: string | null } | null = null

/**
 * The household's timezone, not the viewer's. Bin night, school pickup and a
 * 7pm reminder all mean Melbourne time whether you are reading this from the
 * kitchen or from an airport. Read through a function so a change made in the
 * dashboard applies without a redeploy. A value no clock knows falls back to
 * the default rather than throwing from every date on every page, including
 * the Settings page that would fix it.
 */
export function timezone(): string {
  const value = process.env.TIMEZONE?.trim()
  if (!value) return DEFAULT_TIMEZONE
  if (zoneChecked?.value !== value) {
    zoneChecked = { value, zone: canonicalTimeZone(value) }
    if (!zoneChecked.zone) console.warn(`[env] TIMEZONE "${value}" is not a time zone; using ${DEFAULT_TIMEZONE}`)
  }
  return zoneChecked.zone ?? DEFAULT_TIMEZONE
}

/**
 * A zone's own name, as Google, Graph, Postgres and the weather all expect it
 * ('australia/perth' is Australia/Perth), or null when it is no zone. An
 * offset such as +10:00 is refused: it knows nothing of daylight saving, and
 * Postgres reads its sign the other way round.
 */
export function canonicalTimeZone(value: string): string | null {
  try {
    const zone = new Intl.DateTimeFormat('en', { timeZone: value.trim() }).resolvedOptions().timeZone
    return /^[+-]/.test(zone) ? null : zone
  } catch {
    return null
  }
}

/** True for a zone Intl can format in, such as Australia/Melbourne; see canonicalTimeZone. */
export function isTimeZone(value: string): boolean {
  return canonicalTimeZone(value) !== null
}

/** 'metric' unless the household explicitly chooses imperial. */
export function units(): 'metric' | 'imperial' {
  return (process.env.UNITS ?? '').toLowerCase() === 'imperial' ? 'imperial' : 'metric'
}
