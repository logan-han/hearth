import { describe, it, expect, beforeEach, vi } from 'vitest'

const q = vi.hoisted(() => ({
  pruneActivity: vi.fn(async (_days?: number) => 0),
  retireStaleProposals: vi.fn(async (_now: Date) => ({ expired: 0, superseded: 0 })),
}))
vi.mock('@/lib/db/queries', () => q)

const { pruneUsedCodes } = vi.hoisted(() => ({ pruneUsedCodes: vi.fn(async () => {}) }))
vi.mock('@/lib/oauth/server', () => ({ pruneUsedCodes }))

const { GET } = await import('@/app/api/tidy/route')

const SECRET = 'a-long-random-cron-secret'

function tidy(headers: Record<string, string> = {}) {
  return GET(new Request('https://hearth.test/api/tidy', { headers }))
}
const asCron = () => tidy({ authorization: `Bearer ${SECRET}` })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  process.env.CRON_SECRET = SECRET
  q.pruneActivity.mockResolvedValue(0)
  q.retireStaleProposals.mockResolvedValue({ expired: 0, superseded: 0 })
  pruneUsedCodes.mockResolvedValue(undefined)
})

/** Whether anything reached the database. */
const touched = () => q.pruneActivity.mock.calls.length + q.retireStaleProposals.mock.calls.length + pruneUsedCodes.mock.calls.length > 0

describe('GET /api/tidy authorisation', () => {
  it('turns away a call with no secret, before anything touches the database', async () => {
    expect((await tidy()).status).toBe(401)
    expect(touched()).toBe(false)
  })

  it('turns away the wrong secret, and the right one without its Bearer prefix', async () => {
    expect((await tidy({ authorization: 'Bearer not-it' })).status).toBe(401)
    expect((await tidy({ authorization: SECRET })).status).toBe(401)
    expect(touched()).toBe(false)
  })

  it('lets nobody in while CRON_SECRET is unset, whatever they send', async () => {
    delete process.env.CRON_SECRET
    expect((await tidy({ authorization: 'Bearer ' })).status).toBe(401)
    expect((await tidy({ authorization: 'Bearer undefined' })).status).toBe(401)
    expect(touched()).toBe(false)
  })
})

describe('GET /api/tidy', () => {
  it('prunes the activity log to ninety days, forgets used OAuth codes and retires stale proposals', async () => {
    q.pruneActivity.mockResolvedValue(4)
    q.retireStaleProposals.mockResolvedValue({ expired: 2, superseded: 1 })
    const res = await asCron()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, activity_pruned: 4, proposals_retired: { expired: 2, superseded: 1 } })
    expect(q.pruneActivity).toHaveBeenCalledWith(90)
    expect(pruneUsedCodes).toHaveBeenCalledOnce()
    expect(q.retireStaleProposals).toHaveBeenCalledWith(expect.any(Date))
  })

  it('runs every step when one fails, and answers 500 naming it so the cron log shows it', async () => {
    q.pruneActivity.mockRejectedValue(new Error('connection reset'))
    const res = await asCron()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      ok: false,
      activity_pruned: null,
      proposals_retired: { expired: 0, superseded: 0 },
      failed: ['prune the activity log'],
    })
    expect(pruneUsedCodes).toHaveBeenCalledOnce()
    expect(q.retireStaleProposals).toHaveBeenCalledOnce()
    expect(console.error).toHaveBeenCalledWith('[tidy] could not prune the activity log:', 'connection reset')
  })
})
