import { NextResponse } from 'next/server'
import { createHash, timingSafeEqual } from 'node:crypto'
import { pruneActivity, retireStaleProposals } from '@/lib/db/queries'
import { pruneUsedCodes } from '@/lib/oauth/server'
import { describeError } from '@/lib/errors'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const digest = (text: string) => createHash('sha256').update(text).digest()

/**
 * Vercel Cron calls this once a day (vercel.json) and sends the project's
 * CRON_SECRET as a bearer token. The secret is read from the deployment's
 * environment, never from the settings store, so a caller without it is
 * turned away before anything touches the database: a refusal that woke Neon
 * would let anyone keep it awake by calling every few minutes. With no secret
 * set, nobody gets in. Digests are compared so the check takes the same time
 * whatever was sent.
 */
function authorised(req: Request): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  return timingSafeEqual(digest(req.headers.get('authorization') ?? ''), digest(`Bearer ${secret}`))
}

/**
 * The day's tidying. Each step stands alone, so one that fails leaves the
 * others to run, and the call then answers 500 so the cron's log shows it.
 */
export async function GET(req: Request) {
  if (!authorised(req)) return NextResponse.json({ ok: false }, { status: 401 })

  const failed: string[] = []
  const step = async <T,>(name: string, work: () => Promise<T>): Promise<T | null> => {
    try {
      return await work()
    } catch (err) {
      console.error(`[tidy] could not ${name}:`, describeError(err))
      failed.push(name)
      return null
    }
  }

  // Each member's record of what was changed keeps ninety days.
  const activity = await step('prune the activity log', () => pruneActivity(90))
  // A used OAuth code is remembered only until it would have expired anyway.
  await step('prune used OAuth codes', () => pruneUsedCodes())
  // A proposal whose occasion has passed, or whose event got to the calendar
  // another way, is no longer a question for anyone. The lists already hide
  // these; this writes down why.
  const proposals = await step('retire stale proposals', () => retireStaleProposals(new Date()))

  return NextResponse.json(
    { ok: failed.length === 0, activity_pruned: activity, proposals_retired: proposals, ...(failed.length ? { failed } : {}) },
    { status: failed.length ? 500 : 200 },
  )
}
