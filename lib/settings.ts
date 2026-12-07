import { eq } from 'drizzle-orm'
import { db } from './db'
import { secrets } from './db/schema'
import { encrypt, decrypt } from './crypto'
import { formatLocal } from './cron'
import { timezone } from './env'

/**
 * Settings an admin may change from the dashboard. Anything not on this list
 * cannot be written, so a compromised session cannot repoint DATABASE_URL or
 * rewrite TOKEN_ENC_KEY, which is what decrypts everything else here.
 */
export const MANAGED_KEYS = [
  'TAVILY_API_KEY',
  'OPENWEATHER_API_KEY',
  'POCKETSMITH_DEVELOPER_KEY',
  'NOTION_TOKEN',
  'JIRA_BASE_URL',
  'JIRA_EMAIL',
  'JIRA_API_TOKEN',
  'JIRA_PROJECT_KEY',
  'TIMEZONE',
  'UNITS',
] as const

export type ManagedKey = (typeof MANAGED_KEYS)[number]

/**
 * Which settings are credentials, and so are never rendered back to the
 * browser. Declared rather than inferred from the name: JIRA_PROJECT_KEY is a
 * board code like HTL, and a name-matching rule hid it behind dots.
 */
const CREDENTIALS = new Set<string>([
  'TAVILY_API_KEY',
  'OPENWEATHER_API_KEY',
  'POCKETSMITH_DEVELOPER_KEY',
  'NOTION_TOKEN',
  'JIRA_API_TOKEN',
])

export function isManaged(key: string): key is ManagedKey {
  return (MANAGED_KEYS as readonly string[]).includes(key)
}

export function isSecretShaped(key: string): boolean {
  return CREDENTIALS.has(key)
}

/**
 * The `updated_by` a row carries when its value was taken from the
 * deployment's environment rather than typed into the dashboard.
 */
export const FROM_ENVIRONMENT = 'environment'

/** What the store holds for one key, decrypted: the value and who last wrote it. */
type StoredValue = { value: string; updatedAt: Date; updatedBy: string | null }

/** What one read of the store found. */
type Store = { values: Map<ManagedKey, StoredValue> }

let reading: Promise<Store> | null = null

/** Put a value where the rest of the code reads it. An empty value is an unset key. */
function apply(key: string, value: string): void {
  if (value) process.env[key] = value
  else delete process.env[key]
}

/**
 * Read every managed setting from the store and put it where the code reads
 * it. Called at the start of every request and never memoised: under Fluid
 * compute several instances serve at once, each with its own process.env, and
 * a memo meant a key saved on the dashboard was applied on one instance and
 * unknown to the others for up to a minute, so the page that rendered on one
 * of the others said it was not set. One small read per request is what makes
 * the database the only source of truth. Concurrent callers within one
 * instance share the read in flight. Copying into process.env spares
 * threading an async accessor through every `process.env.X` read.
 *
 * Every managed setting has one home. The store owns a key from the moment it
 * holds a row for it; a key the store has never seen is imported from the
 * deployment's environment, once, and owned from then on. An env var changed
 * after that is simply never read.
 */
export function hydrateSecrets(): Promise<void> {
  return readStore().then(() => undefined)
}

function readStore(): Promise<Store> {
  if (!reading) {
    reading = load().finally(() => {
      reading = null
    })
  }
  return reading
}

async function load(): Promise<Store> {
  const out = new Map<ManagedKey, StoredValue>()
  try {
    const stored = new Map((await db().select().from(secrets)).map((r) => [r.key, r]))
    for (const key of MANAGED_KEYS) {
      const row = stored.get(key)
      if (row) {
        try {
          const value = await decrypt(row.value)
          apply(key, value)
          out.set(key, { value, updatedAt: row.updatedAt, updatedBy: row.updatedBy })
        } catch (err) {
          console.error(`[settings] could not decrypt ${key}:`, err)
        }
        continue
      }
      // With no row, process.env still holds whatever the deployment set:
      // nothing here has written to it yet. That is the seed.
      const fromEnv = process.env[key]
      if (fromEnv) out.set(key, await seed(key, fromEnv))
    }
  } catch (err) {
    // A missing table or an unreachable database must not take Hearth
    // down; whatever the deployment's env vars say still applies.
    console.error('[settings] could not read the settings store, using the environment:', err)
  }
  return { values: out }
}

/**
 * First sight of a key the environment sets: it becomes a row, marked as the
 * environment's, and the store owns it from here. Do-nothing on conflict, so
 * two instances importing at once cannot fight over it, and a value typed
 * into the dashboard in the meantime wins: whoever lost the race reads the
 * row that won.
 */
async function seed(key: ManagedKey, value: string): Promise<StoredValue> {
  const inserted = await db()
    .insert(secrets)
    .values({ key, value: await encrypt(value), updatedBy: FROM_ENVIRONMENT })
    .onConflictDoNothing()
    .returning({ updatedAt: secrets.updatedAt })
  if (inserted.length) {
    console.info(`[settings] ${key} imported from the deployment environment; the dashboard owns it now`)
    apply(key, value)
    return { value, updatedAt: inserted[0].updatedAt, updatedBy: FROM_ENVIRONMENT }
  }
  const [row] = await db().select().from(secrets).where(eq(secrets.key, key))
  const plain = await decrypt(row.value)
  apply(key, plain)
  return { value: plain, updatedAt: row.updatedAt, updatedBy: row.updatedBy }
}

/** Test seam: forget a read in flight. */
export function resetHydration(): void {
  reading = null
}

export async function setSecret(key: ManagedKey, value: string, updatedBy: string): Promise<void> {
  const encrypted = await encrypt(value)
  await db()
    .insert(secrets)
    .values({ key, value: encrypted, updatedBy })
    .onConflictDoUpdate({ target: secrets.key, set: { value: encrypted, updatedAt: new Date(), updatedBy } })
  apply(key, value)
}

/**
 * Unset a key for good. The row stays, holding an empty value, so the key is
 * not seeded from the environment again on the next cold start: removed means
 * removed, whatever the deployment's env vars still say.
 */
export async function clearSecret(key: ManagedKey, updatedBy: string): Promise<void> {
  await setSecret(key, '', updatedBy)
}

/**
 * How the dashboard presents each setting: what to call it in plain words,
 * which service it belongs to, and where to go to get one. Keyed by env var
 * because that is what the deployment actually reads.
 */
export const SETTING_META: Record<
  ManagedKey,
  {
    group: string
    label: string
    help?: string
    link?: { href: string; text: string }
    /** Renders as an on/off switch instead of a text field. Values are 'on'/'off'. */
    toggle?: boolean
    /** Renders as a dropdown of these values instead of a text field. */
    options?: readonly string[]
  }
> = {
  TAVILY_API_KEY: {
    group: 'Web search', label: 'Tavily key',
    link: { href: 'https://app.tavily.com', text: 'app.tavily.com' },
  },
  OPENWEATHER_API_KEY: {
    group: 'Weather', label: 'OpenWeatherMap key',
    help: 'Powers the weather tool and the morning brief. The free tier is plenty.',
    link: { href: 'https://home.openweathermap.org/api_keys', text: 'openweathermap.org' },
  },
  POCKETSMITH_DEVELOPER_KEY: {
    group: 'Money', label: 'PocketSmith key',
    help: 'Transactions, categorised spending and budgets; members can file, note and label transactions too.',
    link: { href: 'https://my.pocketsmith.com/security', text: 'PocketSmith security' },
  },
  NOTION_TOKEN: {
    group: 'Notes', label: 'Notion token',
    help: 'Share each page with the integration in Notion, or it sees nothing.',
    link: { href: 'https://www.notion.so/my-integrations', text: 'Notion integrations' },
  },
  JIRA_BASE_URL: { group: 'Tasks', label: 'Jira site', help: 'e.g. https://yoursite.atlassian.net' },
  JIRA_EMAIL: { group: 'Tasks', label: 'Atlassian account' },
  JIRA_API_TOKEN: {
    group: 'Tasks', label: 'Jira token',
    help: 'A plain token, not a scoped one. Scoped tokens 401 against the site URL.',
    link: { href: 'https://id.atlassian.com/manage-profile/security/api-tokens', text: 'Atlassian API tokens' },
  },
  JIRA_PROJECT_KEY: { group: 'Tasks', label: 'Board', help: 'Where new tasks go, e.g. HTL.' },
  TIMEZONE: {
    group: 'Behaviour', label: 'Household timezone',
    help: 'Where the house is, not where you are reading this. Calendar entries mean this time wherever anyone happens to be.',
  },
  UNITS: {
    group: 'Behaviour', label: 'Units',
    help: 'Metric or imperial, for weather, distances and recipes.',
    options: ['metric', 'imperial'],
  },
}

export const SETTING_GROUPS = [
  'Money',
  'Tasks',
  'Notes',
  'Web search',
  'Weather',
  'Behaviour',
] as const


export type SettingView = {
  key: string
  group: string
  label: string
  help?: string
  link?: { href: string; text: string }
  toggle?: boolean
  options?: readonly string[]
  secret: boolean
  set: boolean
  /** Present only for non-secret settings; credentials are never sent back. */
  value: string | null
  /**
   * Where the value was written from: this dashboard, or the deployment's
   * environment the first time the setting was seen. Null while the key is
   * unset.
   */
  origin: 'dashboard' | 'environment' | null
  updatedAt: string | null
  updatedBy: string | null
  /** When the value was written, in household time: "28 Aug" and the full form. */
  savedOn: string | null
  savedAt: string | null
}

/**
 * The page's rows, from the store itself rather than from this instance's
 * process.env: a key saved a moment ago on another instance is set, and says
 * so, whatever this instance had applied.
 */
export async function listSettings(): Promise<SettingView[]> {
  const stored = (await readStore()).values

  return MANAGED_KEYS.map((key) => {
    const row = stored.get(key)
    const secret = isSecretShaped(key)
    const set = Boolean(row?.value)
    return {
      key,
      ...SETTING_META[key],
      secret,
      set,
      value: secret ? null : row?.value || null,
      origin: row && set ? (row.updatedBy === FROM_ENVIRONMENT ? 'environment' : 'dashboard') : null,
      updatedAt: row?.updatedAt.toISOString() ?? null,
      updatedBy: row?.updatedBy ?? null,
      // Formatted here, in the household's zone, so the server-rendered page
      // and the browser agree on the day.
      savedOn: row ? new Intl.DateTimeFormat('en-AU', { timeZone: timezone(), day: 'numeric', month: 'short' }).format(row.updatedAt) : null,
      savedAt: row ? formatLocal(row.updatedAt) : null,
    }
  })
}
