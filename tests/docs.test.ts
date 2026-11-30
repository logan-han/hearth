import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MANAGED_KEYS } from '@/lib/settings'
import { allToolNames } from '@/lib/tools'

/**
 * What the docs say against what the code does. Each of these drifted once
 * with nothing noticing: variables the code reads that .env.example never
 * named, placeholders there that the store imported as real values, and tool
 * counts in the README several tools behind.
 */

// fileURLToPath, not .pathname: a checkout under a folder with a space in its
// name would otherwise be looked for at a %20 path that does not exist.
const root = fileURLToPath(new URL('..', import.meta.url))

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(ts|tsx|mjs)$/.test(name) ? [path] : []
  })
}

const example = new Map(
  [...readFileSync(join(root, '.env.example'), 'utf8').matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((m) => [m[1], m[2]]),
)

/** Set by the platform, not by whoever deploys. */
const PLATFORM = /^(NODE_ENV|NEXT_RUNTIME|VERCEL_\w+)$/

/** The dashboard settings .env.example fills in on purpose, as their starting values. */
const STARTING_VALUES: readonly string[] = ['TIMEZONE', 'UNITS']

/** Every file of code, scripts and configuration the deployment runs or is built from. */
const codeAndConfig = () => [
  ...['lib', 'app', 'scripts'].flatMap((dir) => sourceFiles(join(root, dir))),
  ...['drizzle.config.ts', 'next.config.ts', 'vercel.json', '.env.example', 'AGENTS.md', 'package.json'].map((f) => join(root, f)),
]

/** The lines of these files that match, with where each is. */
const linesMatching = (files: string[], pattern: RegExp) =>
  files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .map((line, i) => ({ file: file.slice(root.length), line: i + 1, text: line.trim() }))
      .filter((l) => pattern.test(l.text)),
  )

describe('.env.example', () => {
  it('names every variable the code reads', () => {
    const sources = [
      ...['lib', 'app', 'scripts'].flatMap((dir) => sourceFiles(join(root, dir))),
      join(root, 'drizzle.config.ts'),
    ]
    const read = new Set<string>()
    for (const file of sources) {
      const text = readFileSync(file, 'utf8')
      // Two letters at least: a comment's `process.env.X` is not a variable.
      for (const m of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|\b(?:required|optional|idSet)\('([A-Z][A-Z0-9_]+)'\)/g)) {
        read.add(m[1] ?? m[2])
      }
    }
    // A scan that matched nothing would pass whatever the file says.
    expect(read.has('DATABASE_URL') && read.has('TOKEN_ENC_KEY')).toBe(true)
    expect([...read].filter((key) => !PLATFORM.test(key) && !example.has(key)).sort()).toEqual([])
  })

  it('names every setting the dashboard manages', () => {
    expect(MANAGED_KEYS.filter((key) => !example.has(key))).toEqual([])
  })

  it('leaves the other dashboard settings empty, so a copy of it seeds no placeholder', () => {
    // The store imports whatever a managed key holds on first sight and never
    // reads it again: a sample bot token here once kept an admin from /setup.
    expect(MANAGED_KEYS.filter((key) => example.get(key) && !STARTING_VALUES.includes(key))).toEqual([])
  })
})

describe('the README', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')

  /** The number a sentence of the README gives, wherever its lines happen to wrap. */
  function claimed(sentence: string): number {
    const found = readme.match(new RegExp(sentence.replace(/ /g, '\\s+')))
    expect(found, sentence).toBeTruthy()
    return Number(found![1])
  }

  it('counts the tools as the code does', () => {
    expect(claimed('handed all (\\d+) tools')).toBe(allToolNames().length)
  })

  it('mentions Telegram only in the note that says when it was removed', () => {
    const lines = readme.split('\n').filter((line) => /telegram/i.test(line))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/Telegram was removed on \d{1,2} \w+ \d{4}/)
  })
})

describe('a household with no chat', () => {
  // The Telegram bot is gone, and nothing it needed may be left behind: not a
  // token, a webhook, a chat id to post to, or a dependency.
  const CHAT_ERA = /\b(?:telegram|grammy|botfather|webhook)\b|chat[ _]?id/i

  it('names nothing of the chat in code, scripts, settings or docs', () => {
    expect(linesMatching(codeAndConfig(), CHAT_ERA)).toEqual([])
  })

  it('leaves only the dated removal note in the README', () => {
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    const lines = readme.split('\n').filter((line) => CHAT_ERA.test(line))
    expect(lines).toEqual([expect.stringMatching(/Telegram was removed on \d{1,2} \w+ \d{4}/)])
  })
})

describe('a household with no scheduled jobs', () => {
  // Hearth runs nothing on a schedule but the daily tidy-up, so nothing that
  // set a job up, ran it, traced it or read back what it found may be left:
  // not a tool, a setting, a model provider, the scheduler or a dependency.
  const SCHEDULER_ERA = /\b(?:qstash|upstash|langfuse|openrouter|opentelemetry|croner|create_automation|list_automations|pause_automation|delete_automation|list_reports|hand_off|create_helper|tick_secret|llm_order)\b|\/api\/tick\b/i

  it('names nothing of them in code, scripts, settings or docs', () => {
    expect(linesMatching(codeAndConfig(), SCHEDULER_ERA)).toEqual([])
  })

  it('leaves them only in the dated removal note in the README', () => {
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    const lines = readme.split('\n').filter((line) => SCHEDULER_ERA.test(line))
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.filter((line) => !line.startsWith('>'))).toEqual([])
    expect(readme).toMatch(/Scheduled jobs were removed on \d{1,2} \w+ \d{4}/)
  })
})
