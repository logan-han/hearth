import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { freshDb, closeDb } from './helpers/db'
import * as q from '@/lib/db/queries'
import type { ToolContext } from '@/lib/tools/context'

const listEvents = vi.fn()
const createEvent = vi.fn()

const clientForIds: number[] = []
const stubClient = (provider: string) => ({ provider, listEvents, createEvent })
// A vi.fn so a test can override it (e.g. mockResolvedValueOnce([])) for the "nobody
// linked" arms; vi.clearAllMocks() in beforeEach clears call history but keeps this
// default implementation, so every other test sees the same one linked account as before.
const clientsForMock = vi.fn(async (_memberId: number) => [stubClient('google')])
vi.mock('@/lib/providers', async (orig) => {
  const actual = await orig<typeof import('@/lib/providers')>()
  return {
    ...actual,
    clientFor: (id: number, p: string) => {
      clientForIds.push(id)
      return stubClient(p)
    },
    clientsFor: (id: number) => clientsForMock(id),
  }
})

const { calendarTools } = await import('@/lib/tools/calendar')
const { familyCalendarTools } = await import('@/lib/tools/familycal')
const { memoryTools } = await import('@/lib/tools/memory')
const { searchTools } = await import('@/lib/tools/search')
const { requireMember } = await import('@/lib/tools/context')
const { UnconfirmedError } = await import('@/lib/deadline')

let client: PGlite
let ctx: ToolContext
/** The same member's next call: a context of its own, as every MCP call gets. */
const later = (over: Partial<ToolContext> = {}): ToolContext => ({ ...ctx, ...over })
/** Someone else in the family. */
const another = (name = 'Ada', email = 'ada@hearth.example') => q.saveMember({ name, email, allowed: true, isAdmin: false })
/** Where a member links an account, as the tools point them. */
const CONNECT = 'https://hearth.example/connect'

const call = (tools: Record<string, unknown>, name: string, args: unknown) =>
  ((tools[name] as { execute: unknown }).execute as (a: unknown, o: unknown) => Promise<Record<string, unknown>>)(args, {})

beforeEach(async () => {
  vi.clearAllMocks()
  process.env.TOKEN_ENC_KEY = 'a'.repeat(64)
  process.env.APP_URL = 'https://hearth.example'
  client = (await freshDb()).client
  const member = await q.saveMember({ name: 'Rowan', email: 'rowan@hearth.example', allowed: true, isAdmin: false })
  ctx = { member, memberName: 'Rowan', now: new Date('2026-08-27T00:00:00Z') }
  await q.saveConnection({ memberId: member.id, provider: 'google', email: 'a@b.com', refreshToken: 'r', scopes: null })
})
afterEach(async () => closeDb(client))

describe('requireMember', () => {
  it('explains what to do when nobody is calling as a member', () => {
    expect(() => requireMember({ ...ctx, member: null })).toThrow(/family member: call it with a member's key, or sign in on the dashboard/)
  })
})

describe('links on a page', () => {
  // An address literal stands in for a public host, so no name is looked up.
  const site = 'https://203.0.113.10'
  const pageWith = (text: string) =>
    new Response(`<p>${text} ${'Term dates and notices. '.repeat(40)}</p>`, { headers: { 'content-type': 'text/html' } })
  const fetchMock = vi.fn()
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset()
  })
  afterEach(() => vi.unstubAllGlobals())

  it('writes a relative link out whole against the page, so the caller can open it', async () => {
    const { buildTools } = await import('@/lib/tools')
    const tools = buildTools(later()) as unknown as Parameters<typeof call>[0]
    fetchMock.mockImplementation(async () =>
      pageWith('<a href="/notices/carnival">Carnival notice</a> <a href="consent?id=7&amp;term=4">Consent form</a>'),
    )
    const page = await call(tools, 'read_url', { url: `${site}/news/week-9` })
    expect(page.text).toContain(`Carnival notice [${site}/notices/carnival]`)
    expect((await call(tools, 'read_url', { url: `${site}/notices/carnival` })).kind).toBe('page')
    expect((await call(tools, 'read_url', { url: `${site}/news/consent?id=7&term=4` })).kind).toBe('page')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })
})

describe('calendar tools', () => {
  it('reads a window as Melbourne local time', async () => {
    listEvents.mockResolvedValue({ events: [], more: false })
    await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27T00:00', to: '2026-08-28T00:00' })
    // 27 Aug is AEST, so local midnight is 14:00 UTC the day before.
    expect((listEvents.mock.calls[0][0] as Date).toISOString()).toBe('2026-08-26T14:00:00.000Z')
  })

  it('reads a date alone as the end of a window as the whole of that day', async () => {
    listEvents.mockResolvedValue({ events: [], more: false })
    await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27', to: '2026-08-27' })
    const [from, to] = listEvents.mock.calls[0] as [Date, Date]
    expect(from.toISOString()).toBe('2026-08-26T14:00:00.000Z')
    expect(to.toISOString()).toBe('2026-08-27T14:00:00.000Z')
  })

  it('renders each event with a local time alongside the raw one', async () => {
    listEvents.mockResolvedValue({ events: [{ id: 'e', title: 'X', start: '2026-08-27T00:00:00Z', end: '', allDay: false }], more: false })
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27T00:00', to: '2026-08-28T00:00' })
    const acct = (r.accounts as { events: { start_local: string }[] }[])[0]
    expect(acct.events[0].start_local).toMatch(/Aug/)
  })

  it('gives a timed event its local end too', async () => {
    listEvents.mockResolvedValue({ events: [{ id: 'e', title: 'Dentist', start: '2026-10-13T22:00:00.0000000Z', end: '2026-10-13T23:00:00.0000000Z', allDay: false }], more: false })
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-10-14', to: '2026-10-14' })
    const [e] = (r.accounts as { events: Record<string, string>[] }[])[0].events
    expect(e).toMatchObject({ start_local: 'Wed, 14 Oct 2026, 9:00 am', end_local: 'Wed, 14 Oct 2026, 10:00 am' })
  })

  it('defaults an event to one hour', async () => {
    createEvent.mockResolvedValue({ id: 'e', title: 'T', start: '', end: '', allDay: false })
    await call(calendarTools(ctx), 'create_calendar_event', { title: 'T', start: '2026-08-27T09:00', all_day: false })
    const arg = createEvent.mock.calls[0][0] as { start: Date; end: Date }
    expect(arg.end.getTime() - arg.start.getTime()).toBe(3_600_000)
  })

  it('reads a date alone as an all-day event over the household\'s own day', async () => {
    createEvent.mockResolvedValue({ id: 'e', title: 'School photos', start: '', end: '', allDay: true })
    // 10 October is after Melbourne's clocks go forward, so its midnight is 13:00 UTC the day before.
    const r = await call(calendarTools(ctx), 'create_calendar_event', { title: 'School photos', start: '2026-10-10', all_day: false })
    const arg = createEvent.mock.calls[0][0] as { start: Date; end: Date; allDay: boolean }
    expect(arg.allDay).toBe(true)
    expect(arg.start.toISOString()).toBe('2026-10-09T13:00:00.000Z')
    expect(arg.end.toISOString()).toBe('2026-10-10T13:00:00.000Z')
    expect(r.start_local).toBe('Sat, 10 Oct 2026')
  })

  it('reads an all-day end as the last day it covers, and one on the start day as that day', async () => {
    createEvent.mockResolvedValue({ id: 'e', title: 'Camp', start: '', end: '', allDay: true })
    await call(calendarTools(ctx), 'create_calendar_event', { title: 'Camp', start: '2026-09-25', end: '2026-09-28', all_day: true })
    await call(calendarTools(ctx), 'create_calendar_event', { title: 'Fete', start: '2026-09-26T09:00', end: '2026-09-26', all_day: true })
    const [camp, fete] = createEvent.mock.calls.map(([a]) => a as { start: Date; end: Date })
    // Friday the 25th to Monday the 28th, the Monday included: it ends at midnight going into the 29th.
    expect([camp.start.toISOString(), camp.end.toISOString()]).toEqual(['2026-09-24T14:00:00.000Z', '2026-09-28T14:00:00.000Z'])
    expect([fete.start.toISOString(), fete.end.toISOString()]).toEqual(['2026-09-25T14:00:00.000Z', '2026-09-26T14:00:00.000Z'])
  })

  it('hands back a created all-day event ending on its last day, not the provider\'s day after', async () => {
    // As Google and Microsoft each return "Fri 9 to Sun 11 Oct".
    createEvent.mockResolvedValueOnce({ id: 'g', title: 'Camp', start: '2026-10-09', end: '2026-10-12', allDay: true })
    createEvent.mockResolvedValueOnce({ id: 'm', title: 'Camp', start: '2026-10-09T00:00:00.0000000Z', end: '2026-10-12T00:00:00.0000000Z', allDay: true })
    for (const provider of ['google', 'microsoft'] as const) {
      const r = await call(calendarTools(ctx), 'create_calendar_event', { title: 'Camp', start: '2026-10-09', end: '2026-10-11', all_day: true, provider })
      expect(r.created).toMatchObject({ start: '2026-10-09', end: '2026-10-11', end_local: 'Sun, 11 Oct 2026' })
    }
  })

  it('makes the day the clocks go back a whole day, not 24 hours of it', async () => {
    createEvent.mockResolvedValue({ id: 'e', title: 'Swap', start: '', end: '', allDay: true })
    // 5 April 2026 is 25 hours long in Melbourne.
    await call(calendarTools(ctx), 'create_calendar_event', { title: 'Swap', start: '2026-04-05', all_day: true })
    const arg = createEvent.mock.calls[0][0] as { start: Date; end: Date }
    expect(arg.end.getTime() - arg.start.getTime()).toBe(25 * 3_600_000)
  })

  it('surfaces a create failure', async () => {
    createEvent.mockRejectedValue(new Error('calendar full'))
    const r = await call(calendarTools(ctx), 'create_calendar_event', { title: 'T', start: '2026-08-27T09:00', all_day: false })
    expect(String(r.error)).toContain('calendar full')
  })

  it('says an event whose request ran out of time may be there, has the caller check first, and keeps it off the record', async () => {
    const { buildTools } = await import('@/lib/tools')
    const tools = buildTools(later()) as unknown as Parameters<typeof call>[0]
    createEvent.mockRejectedValueOnce(new UnconfirmedError())
    const r = await call(tools, 'create_calendar_event', { title: 'T', start: '2026-08-27T09:00', all_day: false })
    expect(String(r.error)).toContain('may or may not have gone through. Check before trying it again.')
    expect(r.maybe_done).toBe(true)
    // Not on the record of what was changed: it may not have been.
    expect(await q.recentActivity({ memberId: ctx.member!.id })).toEqual([])
    // A timeout before the request, on the token, is only a failure: nothing was asked.
    createEvent.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
    const plain = await call(tools, 'create_calendar_event', { title: 'T', start: '2026-08-27T09:00', all_day: false })
    expect(plain.error).toBeDefined()
    expect(plain.maybe_done).toBeUndefined()
  })

  it('reports one account failing without sinking the reply', async () => {
    listEvents.mockRejectedValue(new Error('Graph said 503'))
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27T00:00', to: '2026-08-28T00:00' })
    expect(String((r.accounts as { error?: string }[])[0].error)).toContain('Graph said 503')
  })

  it('gives an all-day entry its date, not a made-up 10am', async () => {
    listEvents.mockResolvedValue({
      events: [
        { id: 'g', title: 'Show and tell', start: '2026-09-02', end: '2026-09-03', allDay: true },
        { id: 'm', title: 'Pupil free day', start: '2026-09-04T00:00:00.0000000', end: '2026-09-05T00:00:00.0000000', allDay: true },
      ],
      more: false,
    })
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-09-01T00:00', to: '2026-09-07T00:00' })
    const shown = (r.accounts as { events: { start_local: string }[] }[])[0].events.map((e) => e.start_local)
    expect(shown).toEqual(['Wed, 2 Sept 2026', 'Fri, 4 Sept 2026'])
  })

  it('gives an all-day entry its first and last day, as the tools that make events take them', async () => {
    // Both providers end an all-day entry on the day after; copied across as
    // an end, that would add a day.
    listEvents.mockResolvedValue({
      events: [
        { id: 'g', title: 'Camp', start: '2026-10-09', end: '2026-10-12', allDay: true },
        { id: 'm', title: 'Pupil free day', start: '2026-09-04T00:00:00.0000000Z', end: '2026-09-05T00:00:00.0000000Z', allDay: true },
        { id: 'x', title: 'No end given', start: '2026-09-06', end: '', allDay: true },
      ],
      more: false,
    })
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-09-01', to: '2026-10-31' })
    const shown = (r.accounts as { events: Record<string, string>[] }[])[0].events
    expect(shown.map(({ start, end, end_local }) => ({ start, end, end_local }))).toEqual([
      { start: '2026-10-09', end: '2026-10-11', end_local: 'Sun, 11 Oct 2026' },
      { start: '2026-09-04', end: '2026-09-04', end_local: 'Fri, 4 Sept 2026' },
      { start: '2026-09-06', end: '2026-09-06', end_local: 'Sun, 6 Sept 2026' },
    ])
  })

  it('turns a missing link into a pointer at the Connect page', async () => {
    const { NotConnectedError } = await import('@/lib/providers/token')
    listEvents.mockRejectedValue(new NotConnectedError('google'))
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27T00:00', to: '2026-08-28T00:00' })
    expect(String((r.accounts as { error?: string }[])[0].error)).toBe(`No google account linked. Link one on Hearth's Connect page: ${CONNECT}.`)
  })

  it('turns a link the provider stopped honouring into the same nudge', async () => {
    const { ReconnectNeededError } = await import('@/lib/providers/token')
    listEvents.mockRejectedValue(new ReconnectNeededError('google'))
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27T00:00', to: '2026-08-28T00:00' })
    expect(String((r.accounts as { error?: string }[])[0].error)).toContain(`expired or been revoked. Link it again on Hearth's Connect page: ${CONNECT}.`)
  })

  it('creates on the named provider, honouring an explicit end', async () => {
    createEvent.mockResolvedValue({ id: 'e', title: 'T', start: '', end: '', allDay: false })
    const r = await call(calendarTools(ctx), 'create_calendar_event', {
      title: 'T', start: '2026-08-27T09:00', end: '2026-08-27T11:30', all_day: false, provider: 'microsoft',
    })
    expect(r.provider).toBe('microsoft')
    const arg = createEvent.mock.calls[0][0] as { start: Date; end: Date }
    expect(arg.end.getTime() - arg.start.getTime()).toBe(2.5 * 3_600_000)
  })

  it('shows an event that has no start time without inventing one', async () => {
    listEvents.mockResolvedValue({ events: [{ id: 'e', title: 'X', start: '', end: '', allDay: true }], more: false })
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27T00:00', to: '2026-08-28T00:00' })
    expect((r.accounts as { events: { start_local: string }[] }[])[0].events[0].start_local).toBe('')
  })

  it('says when a range holds more events than one listing returns, so the time after them is not read as free', async () => {
    listEvents.mockResolvedValue({ events: [{ id: 'e', title: 'Standup', start: '2026-09-01T23:00:00Z', end: '', allDay: false }], more: true })
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-09-01T00:00', to: '2026-10-01T00:00' })
    const [account] = r.accounts as Record<string, unknown>[]
    expect(account.truncated).toBe(true)
    expect(String(account.note)).toContain('not free')

    listEvents.mockResolvedValue({ events: [], more: false })
    const whole = await call(calendarTools(ctx), 'list_calendar', { from: '2026-09-01T00:00', to: '2026-09-02T00:00' })
    expect((whole.accounts as Record<string, unknown>[])[0]).not.toHaveProperty('truncated')
  })

  it('restricts the listing to the named provider when one is given', async () => {
    listEvents.mockResolvedValue({ events: [], more: false })
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27T00:00', to: '2026-08-28T00:00', provider: 'microsoft' })
    expect((r.accounts as { provider: string }[])[0].provider).toBe('microsoft')
  })

  it('says so when no calendar is linked', async () => {
    clientsForMock.mockResolvedValueOnce([])
    const listing = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27T00:00', to: '2026-08-28T00:00' })
    expect(String(listing.error)).toBe(`No calendar linked. Link one on Hearth's Connect page: ${CONNECT}.`)

    clientsForMock.mockResolvedValueOnce([])
    const creating = await call(calendarTools(ctx), 'create_calendar_event', { title: 'T', start: '2026-08-27T09:00', all_day: false })
    expect(String(creating.error)).toContain('No calendar linked')
  })
})

describe('list_calendar is the caller\'s own', () => {
  it('names each calendar as the family names it, and reads only the caller\'s accounts', async () => {
    await another()
    listEvents.mockResolvedValue({ events: [], more: false })
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27', to: '2026-08-28', everyone: true })
    expect(r.accounts).toEqual([{ calendar: "Rowan's Google Calendar", provider: 'google', events: [] }])
    expect(clientsForMock).toHaveBeenCalledTimes(1)
    expect(clientsForMock).toHaveBeenCalledWith(ctx.member!.id)
  })

  it('reports a link that will not answer as its own account, by name', async () => {
    const { ReconnectNeededError } = await import('@/lib/providers/token')
    listEvents.mockRejectedValueOnce(new ReconnectNeededError('google'))
    const r = await call(calendarTools(ctx), 'list_calendar', { from: '2026-08-27', to: '2026-08-28' })
    const [acct] = r.accounts as { calendar: string; error?: string }[]
    expect(acct.calendar).toBe("Rowan's Google Calendar")
    expect(String(acct.error)).toContain(CONNECT)
  })
})

describe('family calendar tools', () => {
  it('adds an event and says so, warning that feeds refresh slowly', async () => {
    const r = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Soccer', start: '2026-08-29T09:00', all_day: false })
    expect(r.id).toBeDefined()
    expect(String(r.added)).toContain('Soccer')
    expect(String(r.note)).toContain('few hours')
  })

  it('says when an event ends as well as when it starts, so nobody asks for an end it already has', async () => {
    // A school term announced by its first day alone had a member ask for end
    // dates the calendar held, and the model rewrote every term to oblige.
    const term = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Term 1', start: '2027-02-02', end: '2027-03-25', all_day: true })
    expect(term.added).toBe('Added to the family calendar: Term 1, Tue, 2 Feb 2027 to Thu, 25 Mar 2027')
    expect(term).toMatchObject({ start_local: 'Tue, 2 Feb 2027', end_local: 'Thu, 25 Mar 2027', all_day: true })

    const day = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Pupil-free day', start: '2026-08-31', all_day: true })
    expect(day.added).toBe('Added to the family calendar: Pupil-free day, Mon, 31 Aug 2026')

    const swim = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swim', start: '2026-08-29T09:00', end: '2026-08-29T10:30', all_day: false })
    expect(swim.added).toBe('Added to the family calendar: Swim, Sat, 29 Aug 2026, 9:00 am to 10:30 am')
    expect(swim).toMatchObject({ start_local: 'Sat, 29 Aug 2026, 9:00 am', end_local: 'Sat, 29 Aug 2026, 10:30 am' })

    const sleepover = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Sleepover', start: '2026-08-29T19:00', end: '2026-08-30T09:00', all_day: false })
    expect(sleepover.added).toBe('Added to the family calendar: Sleepover, Sat, 29 Aug 2026, 7:00 pm to Sun, 30 Aug 2026, 9:00 am')

    const renamed = await call(familyCalendarTools(ctx), 'update_family_event', { id: term.id, title: 'Tintern Term 1' })
    expect(renamed).toMatchObject({ title: 'Tintern Term 1', start_local: 'Tue, 2 Feb 2027', end_local: 'Thu, 25 Mar 2027', was: 'Term 1' })
  })

  it('words a span with no length by its start alone', async () => {
    const { spanLabel } = await import('@/lib/tools/familycal')
    const at = new Date('2026-08-28T23:00:00Z') // 9am on 29 August in Melbourne
    expect(spanLabel(at, at, false)).toBe('Sat, 29 Aug 2026, 9:00 am')
  })

  it('gives an all-day event a whole day', async () => {
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Trip', start: '2026-08-29', all_day: true })
    const [e] = await q.listFamilyEvents(new Date('2026-01-01'), new Date('2027-01-01'))
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(86_400_000)
  })

  it('makes an all-day family event on the day the clocks go back a whole day, not 24 hours of it', async () => {
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swap day', start: '2026-04-05', all_day: true })
    const [e] = await q.listFamilyEvents(new Date('2026-04-01'), new Date('2026-04-10'))
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(25 * 3_600_000)
  })

  it('spans several days when an all-day event is given a later end, that last day included', async () => {
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Cuboree', start: '2026-08-29', end: '2026-09-01', all_day: true })
    const [e] = await q.listFamilyEvents(new Date('2026-08-28'), new Date('2026-09-03'))
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(4 * 86_400_000)
  })

  it('reads a time that carries its own offset as that instant', async () => {
    // A Microsoft event's raw start, copied across: 9am on 14 October in Melbourne.
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Dentist', start: '2026-10-13T22:00:00.0000000Z', all_day: false })
    const [e] = await q.listFamilyEvents(new Date('2026-10-01'), new Date('2026-10-31'))
    expect(e).toMatchObject({ allDay: false, startsAt: new Date('2026-10-13T22:00:00Z'), endsAt: new Date('2026-10-13T23:00:00Z') })
  })

  it('treats a date with no time as all-day, never a midnight event', async () => {
    const r = await call(familyCalendarTools(ctx), 'add_family_event', {
      title: 'Pupil-free day', start: '2026-08-31', all_day: false,
    })
    expect(r.all_day).toBe(true)
    const [e] = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-01'))
    expect(e.allDay).toBe(true)
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(86_400_000)
  })

  it('adds an event for a call with no member behind it under nobody', async () => {
    const r = await call(familyCalendarTools({ ...ctx, member: null }), 'add_family_event', { title: 'Fete', start: '2026-09-12T10:00', all_day: false })
    const [e] = await q.listFamilyEvents(new Date('2026-09-01'), new Date('2026-09-30'))
    expect(e).toMatchObject({ id: r.id, title: 'Fete', createdBy: null })
  })

  it('refuses to add the same event twice', async () => {
    const first = await call(familyCalendarTools(ctx), 'add_family_event', {
      title: 'Soccer', start: '2026-08-29T09:00', all_day: false,
    })
    const again = await call(familyCalendarTools(ctx), 'add_family_event', {
      title: 'soccer', start: '2026-08-29T09:00', all_day: false,
    })
    expect(again.already_on_calendar).toBe(true)
    expect(again.id).toBe(first.id)
    expect(await q.listFamilyEvents(new Date('2026-08-01'), new Date('2026-09-30'))).toHaveLength(1)
  })

  it('lets a cancelled event be added afresh', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', {
      title: 'Soccer', start: '2026-08-29T09:00', all_day: false,
    })
    await call(familyCalendarTools(ctx), 'cancel_family_event', { id: a.id })
    const again = await call(familyCalendarTools(ctx), 'add_family_event', {
      title: 'Soccer', start: '2026-08-29T09:00', all_day: false,
    })
    expect(again.already_on_calendar).toBeUndefined()
    expect(again.id).not.toBe(a.id)
  })

  it('can show cancelled events, to explain a stale subscribed calendar', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', {
      title: 'Gone', start: '2026-08-29T09:00', all_day: false,
    })
    await call(familyCalendarTools(ctx), 'cancel_family_event', { id: a.id })
    const r = await call(familyCalendarTools(ctx), 'list_family_events', {
      from: '2026-08-01', to: '2026-09-30', include_cancelled: true,
    })
    expect((r.events as Record<string, unknown>[])[0]).toMatchObject({ title: 'Gone', cancelled: true })
  })

  it('lists what is on, hiding cancellations', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Gone', start: '2026-08-29T09:00', all_day: false })
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Stays', start: '2026-08-30T09:00', all_day: false })
    await call(familyCalendarTools(ctx), 'cancel_family_event', { id: a.id })
    const r = await call(familyCalendarTools(ctx), 'list_family_events', { from: '2026-08-01', to: '2026-09-30' })
    expect((r.events as { title: string }[]).map((e) => e.title)).toEqual(['Stays'])
  })

  it('reads a date alone as the whole day, and lists what is on during it, a camp begun earlier included', async () => {
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Soccer', start: '2026-09-27T09:00', all_day: false })
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Camp', start: '2026-09-25', end: '2026-09-29', all_day: true })
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Monday', start: '2026-09-28T09:00', all_day: false })
    const sunday = await call(familyCalendarTools(ctx), 'list_family_events', { from: '2026-09-27', to: '2026-09-27' })
    expect((sunday.events as { title: string }[]).map((e) => e.title)).toEqual(['Camp', 'Soccer'])
    const weekend = await call(familyCalendarTools(ctx), 'list_family_events', { from: '2026-09-26', to: '2026-09-27' })
    expect((weekend.events as { title: string }[]).map((e) => e.title)).toEqual(['Camp', 'Soccer'])
  })

  it('lists an all-day event by its dates, the end being the last day it covers', async () => {
    await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Camping', start: '2026-10-09', end: '2026-10-11', all_day: true })
    const r = await call(familyCalendarTools(ctx), 'list_family_events', { from: '2026-10-01', to: '2026-10-31' })
    expect((r.events as Record<string, unknown>[])[0]).toMatchObject({
      title: 'Camping', start_local: 'Fri, 9 Oct 2026', end_local: 'Sun, 11 Oct 2026', all_day: true,
    })
  })

  it('refuses to cancel something that is not there', async () => {
    expect((await call(familyCalendarTools(ctx), 'cancel_family_event', { id: 999 })).error).toBeDefined()
  })

  it('hands back a subscribable feed url', async () => {
    const r = await call(familyCalendarTools(ctx), 'family_calendar_link', {})
    expect(String(r.url)).toMatch(/^https:\/\/hearth\.example\/api\/calendar\/.+\/family\.ics$/)
  })

  it('replaces an event in place: a new title keeps the id, the uid and the day', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Vacation care', start: '2026-09-30', all_day: true })
    const r = await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, title: 'Scouts Cuboree' })
    expect(r).toMatchObject({ id: a.id, title: 'Scouts Cuboree', all_day: true, changed: ['title'] })
    const [e] = await q.listFamilyEvents(new Date('2026-09-29'), new Date('2026-10-02'))
    expect(e).toMatchObject({ id: a.id, title: 'Scouts Cuboree', allDay: true, cancelled: false })
    expect(r.was).toBe('Vacation care')
    expect(String(r.note)).toContain('next refresh')
    // A change that keeps its title says nothing of what it was.
    expect(await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, location: 'Hall' })).not.toHaveProperty('was')
  })

  it('keeps an all-day event a whole day when its end is moved onto its own start, the day the clocks go back included', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swap day', start: '2026-04-05', all_day: true })
    await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, end: '2026-04-05' })
    const [e] = await q.listFamilyEvents(new Date('2026-04-01'), new Date('2026-04-10'))
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(25 * 3_600_000)
  })

  it('moves a timed event keeping its length, unless given a new end', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', {
      title: 'Swim', start: '2026-09-01T09:00', end: '2026-09-01T10:30', all_day: false,
    })
    await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, start: '2026-09-02T14:00' })
    let [e] = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-05'))
    // 2pm on 2 Sep in Melbourne (AEST, UTC+10) is 04:00 UTC.
    expect(e.startsAt.toISOString()).toBe('2026-09-02T04:00:00.000Z')
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(90 * 60_000)
    await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, end: '2026-09-02T16:00' })
    ;[e] = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-05'))
    expect(e.endsAt.toISOString()).toBe('2026-09-02T06:00:00.000Z')
  })

  it('gives an all-day event given a time the default hour, not its old whole day', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Dentist', start: '2026-10-14', all_day: true })
    const r = await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, start: '2026-10-14T09:00' })
    expect(r.all_day).toBe(false)
    const [e] = await q.listFamilyEvents(new Date('2026-10-13'), new Date('2026-10-16'))
    // 9am on 14 October in Melbourne (AEDT, UTC+11) is 22:00 UTC the day before.
    expect(e).toMatchObject({ allDay: false, startsAt: new Date('2026-10-13T22:00:00Z'), endsAt: new Date('2026-10-13T23:00:00Z') })
  })

  it('moves an all-day event keeping its days, by the calendar, across the clocks going forward', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Camp', start: '2026-09-10', end: '2026-09-12', all_day: true })
    // 4 October 2026 is 23 hours long in Melbourne; three days from the 2nd end at midnight into the 5th.
    await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, start: '2026-10-02' })
    const [e] = await q.listFamilyEvents(new Date('2026-09-30'), new Date('2026-10-08'))
    expect(e).toMatchObject({ allDay: true, startsAt: new Date('2026-10-01T14:00:00Z'), endsAt: new Date('2026-10-04T13:00:00Z') })
  })

  it('stores a bare-date start as all-day even when all_day is given as false', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swim', start: '2026-09-01T09:00', all_day: false })
    const r = await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, start: '2026-09-03', all_day: false })
    expect(r.all_day).toBe(true)
    const [e] = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-06'))
    expect(e).toMatchObject({ allDay: true, startsAt: new Date('2026-09-02T14:00:00Z'), endsAt: new Date('2026-09-03T14:00:00Z') })
  })

  it('makes a timed event all-day from a bare date, and will not double another event', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Camp', start: '2026-09-10T09:00', all_day: false })
    const r = await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, start: '2026-09-11' })
    expect(r.all_day).toBe(true)
    const b = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Other', start: '2026-09-11', all_day: true })
    const clash = await call(familyCalendarTools(ctx), 'update_family_event', { id: b.id, title: 'camp' })
    expect(String(clash.error)).toContain('already at that time')
  })

  it('refuses to update a cancelled or unknown event, or to change nothing', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Gone', start: '2026-09-10T09:00', all_day: false })
    expect(String((await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id })).error)).toContain('Nothing to change')
    await call(familyCalendarTools(ctx), 'cancel_family_event', { id: a.id })
    expect(String((await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, title: 'Back' })).error)).toContain('No live family event')
    expect((await call(familyCalendarTools(ctx), 'update_family_event', { id: 999, title: 'x' })).error).toBeDefined()
  })

  it('patches location and description on their own, clearing either with null', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', {
      title: 'Swim', start: '2026-09-01T09:00', all_day: false, location: 'Pool', description: 'Bring togs',
    })
    const r = await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, location: 'Beach', description: null })
    expect(r.changed).toEqual(['location', 'description'])
    const [e] = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-05'))
    expect(e.location).toBe('Beach')
    expect(e.description).toBeNull()
  })

  it('changes only the end of an all-day event, keeping it all-day and that last day included', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Camp', start: '2026-09-10', all_day: true })
    const r = await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, end: '2026-09-13' })
    expect(r.all_day).toBe(true)
    const [e] = await q.listFamilyEvents(new Date('2026-09-09'), new Date('2026-09-15'))
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(4 * 86_400_000)
  })

  it('keeps the times when all_day is restated unchanged beside another edit', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swim', start: '2026-09-01T09:00', end: '2026-09-01T10:30', all_day: false })
    const r = await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, title: 'Swim squad', all_day: false })
    expect(r.title).toBe('Swim squad')
    const [e] = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-05'))
    expect(e).toMatchObject({ allDay: false, startsAt: new Date('2026-08-31T23:00:00Z'), endsAt: new Date('2026-09-01T00:30:00Z') })
  })

  it('turns a timed event into the whole day it was on when only all_day is set', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swim', start: '2026-09-01T09:00', end: '2026-09-01T10:00', all_day: false })
    const r = await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, all_day: true })
    expect(r).toMatchObject({ all_day: true, changed: ['start', 'end', 'all-day'] })
    const [e] = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-05'))
    // Midnight to midnight in Melbourne, 1 September.
    expect(e).toMatchObject({ allDay: true, startsAt: new Date('2026-08-31T14:00:00Z'), endsAt: new Date('2026-09-01T14:00:00Z') })
  })

  it('covers every day a timed event touched once made all-day, but not a day it ended on at midnight', async () => {
    const camp = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Camp', start: '2026-09-01T18:00', end: '2026-09-03T10:00', all_day: false })
    const gig = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Gig', start: '2026-09-05T22:00', end: '2026-09-06T00:00', all_day: false })
    for (const id of [camp.id, gig.id]) await call(familyCalendarTools(ctx), 'update_family_event', { id, all_day: true })
    const rows = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-10'))
    expect(rows.find((e) => e.id === camp.id)).toMatchObject({ startsAt: new Date('2026-08-31T14:00:00Z'), endsAt: new Date('2026-09-03T14:00:00Z') })
    expect(rows.find((e) => e.id === gig.id)).toMatchObject({ startsAt: new Date('2026-09-04T14:00:00Z'), endsAt: new Date('2026-09-05T14:00:00Z') })
  })

  it('ends a day made all-day at the next local midnight, across the clock going back too', async () => {
    // 4 April 2027 runs 25 hours in Melbourne; adding 24 would stop at 11pm.
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swim', start: '2027-04-04T09:00', all_day: false })
    await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, all_day: true })
    const [e] = await q.listFamilyEvents(new Date('2027-04-01'), new Date('2027-04-08'))
    expect(e).toMatchObject({ startsAt: new Date('2027-04-03T13:00:00Z'), endsAt: new Date('2027-04-04T14:00:00Z') })
  })

  it('moves the start to its day too when made all-day with a new end', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swim', start: '2026-09-01T09:00', all_day: false })
    await call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, all_day: true, end: '2026-09-03' })
    const [e] = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-05'))
    expect(e).toMatchObject({ allDay: true, startsAt: new Date('2026-08-31T14:00:00Z'), endsAt: new Date('2026-09-03T14:00:00Z') })
  })

  it('falls back to a default length when a new end is not after the start', async () => {
    const timed = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swim', start: '2026-09-01T09:00', end: '2026-09-01T10:00', all_day: false })
    await call(familyCalendarTools(ctx), 'update_family_event', { id: timed.id, end: '2026-09-01T08:00' })
    let rows = await q.listFamilyEvents(new Date('2026-08-30'), new Date('2026-09-05'))
    let e = rows.find((x) => x.id === timed.id)!
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(3_600_000)

    const allDay = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Trip', start: '2026-09-05', all_day: true })
    await call(familyCalendarTools(ctx), 'update_family_event', { id: allDay.id, end: '2026-09-05' })
    rows = await q.listFamilyEvents(new Date('2026-09-03'), new Date('2026-09-08'))
    e = rows.find((x) => x.id === allDay.id)!
    expect(e.endsAt.getTime() - e.startsAt.getTime()).toBe(86_400_000)
  })

  it('finds nothing left to update when a cancellation won the race first', async () => {
    const a = await call(familyCalendarTools(ctx), 'add_family_event', { title: 'Swim', start: '2026-09-01T09:00', all_day: false })
    const [updated, cancelled] = await Promise.all([
      call(familyCalendarTools(ctx), 'update_family_event', { id: a.id, title: 'Renamed' }),
      call(familyCalendarTools(ctx), 'cancel_family_event', { id: a.id }),
    ])
    expect(cancelled.cancelled).toBe(true)
    expect(String(updated.error)).toContain(`No live family event ${a.id}`)
  })
})

describe('memory tools', () => {
  it('stores, filters and forgets', async () => {
    await call(memoryTools(ctx), 'remember', { fact: 'bin night is Monday' })
    await call(memoryTools(ctx), 'remember', { fact: 'Ada is allergic to peanuts' })
    const filtered = await call(memoryTools(ctx), 'recall', { contains: 'BIN' })
    expect(filtered.memories).toHaveLength(1)
    const all = await call(memoryTools(ctx), 'recall', {})
    expect(all.memories).toHaveLength(2)
    await call(memoryTools(ctx), 'forget', { id: (filtered.memories as { id: number }[])[0].id })
    expect((await call(memoryTools(ctx), 'recall', {})).memories).toHaveLength(1)
  })

  it('finds an old fact behind a hundred newer ones, and says when a list was cut short', async () => {
    await q.addMemory('Ada is allergic to peanuts')
    await q.addMemory('Swim bag needs 100% of the goggles_spare kit')
    for (let i = 0; i < 100; i++) await q.addMemory(`fact ${i}`)
    const found = await call(memoryTools(ctx), 'recall', { contains: 'ALLERG' })
    expect((found.memories as { fact: string }[]).map((m) => m.fact)).toEqual(['Ada is allergic to peanuts'])
    expect(found.note).toBeUndefined()
    // A % or _ is looked for as itself, not as a wildcard.
    expect((await call(memoryTools(ctx), 'recall', { contains: '0%' })).memories).toHaveLength(1)
    expect((await call(memoryTools(ctx), 'recall', { contains: 's_' })).memories).toHaveLength(1)
    const all = await call(memoryTools(ctx), 'recall', {})
    expect(all.memories).toHaveLength(100)
    expect(String(all.note)).toContain('contains')
  })

  it('retires the fact a correction contradicts by a "not" or a number, even without its id, and says which', async () => {
    const old = await call(memoryTools(ctx), 'remember', { fact: 'Ada is allergic to peanuts' })
    const fresh = await call(memoryTools(ctx), 'remember', { fact: 'Ada is not allergic to peanuts' })
    expect(fresh).toMatchObject({ stored: 'Ada is not allergic to peanuts', replaced: old.id, replaced_fact: 'Ada is allergic to peanuts' })
    expect(fresh.possibly_overlapping).toBeUndefined()
    const size = await call(memoryTools(ctx), 'remember', { fact: 'Ada wears size 7 shoes' })
    expect((await call(memoryTools(ctx), 'remember', { fact: 'Ada wears size 8 shoes' })).replaced).toBe(size.id)
    const left = (await call(memoryTools(ctx), 'recall', {})).memories as { fact: string }[]
    expect(left.map((m) => m.fact)).toEqual(['Ada wears size 8 shoes', 'Ada is not allergic to peanuts'])
  })

  it("refuses a correction of a fact someone else has corrected since, and shows the fact as it stands", async () => {
    const old = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Tuesday' })
    const first = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Monday', replaces: old.id })
    const late = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Wednesday', replaces: old.id })
    expect(late).toMatchObject({
      stored: false,
      changed_since_read: { was: { id: old.id, fact: 'bin night is Tuesday' }, now: { id: first.id, fact: 'bin night is Monday' } },
    })
    expect(String(late.note)).toContain(`replaces: ${first.id}`)
    const left = (await call(memoryTools(ctx), 'recall', {})).memories as { fact: string }[]
    expect(left.map((m) => m.fact)).toEqual(['bin night is Monday'])
  })

  it('refuses a correction of a fact forgotten since, and of one that was never there', async () => {
    const old = await call(memoryTools(ctx), 'remember', { fact: 'swimming is on Fridays' })
    await call(memoryTools(ctx), 'forget', { id: old.id })
    const late = await call(memoryTools(ctx), 'remember', { fact: 'swimming is on Saturdays', replaces: old.id })
    expect(late).toMatchObject({ stored: false, changed_since_read: { now: null } })
    expect(String(late.note)).toContain('without replaces')
    expect((await call(memoryTools(ctx), 'remember', { fact: 'x', replaces: 999 })).error).toContain('no fact 999')
    expect((await call(memoryTools(ctx), 'recall', {})).memories).toEqual([])
  })

  it('forgets a fact once, and says what happened to one already forgotten or corrected', async () => {
    const old = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Tuesday' })
    expect(await call(memoryTools(ctx), 'forget', { id: old.id })).toEqual({ forgotten: old.id, fact: 'bin night is Tuesday' })
    expect(await call(memoryTools(ctx), 'forget', { id: old.id })).toEqual({ skipped: true, already_forgotten: old.id })

    const was = await call(memoryTools(ctx), 'remember', { fact: 'Ada wears size 7 shoes' })
    const now = await call(memoryTools(ctx), 'remember', { fact: 'Ada wears size 8 shoes', replaces: was.id })
    expect(await call(memoryTools(ctx), 'forget', { id: was.id })).toMatchObject({
      skipped: true,
      already_replaced_by: { id: now.id, fact: 'Ada wears size 8 shoes' },
    })
    expect((await call(memoryTools(ctx), 'forget', { id: 999 })).error).toContain('no fact 999')
  })

  it('says when the facts were read', async () => {
    expect(String((await call(memoryTools(ctx), 'recall', {})).as_of)).toMatch(/\d{4}/)
  })

  it('turns away a fact that is already known, reworded', async () => {
    const first = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Monday' })
    const again = await call(memoryTools(ctx), 'remember', { fact: 'Bin night is Monday by the way' })
    expect(again.stored).toBe(false)
    expect(again.already_known).toMatchObject({ id: first.id })
    expect((await call(memoryTools(ctx), 'recall', {})).memories).toHaveLength(1)
  })

  it('stores a related fact but points at what it may supersede', async () => {
    const old = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Tuesday' })
    const fresh = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Monday' })
    expect(fresh.stored).toBe('bin night is Monday')
    expect(fresh.possibly_overlapping).toEqual([{ id: old.id, fact: 'bin night is Tuesday' }])
    expect((await call(memoryTools(ctx), 'recall', {})).memories).toHaveLength(2)
  })

  it('replaces the old fact when told which one a correction supersedes', async () => {
    const old = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Tuesday' })
    const fresh = await call(memoryTools(ctx), 'remember', { fact: 'bin night is Monday', replaces: old.id })
    expect(fresh.replaced).toBe(old.id)
    const left = (await call(memoryTools(ctx), 'recall', {})).memories as { id: number }[]
    expect(left.map((m) => m.id)).toEqual([fresh.id])
  })

  it('stores a fact with no member on the context, and settles a question the same way', async () => {
    const noMember = { ...ctx, member: null }
    const stored = await call(memoryTools(noMember), 'remember', { fact: 'bin night is Monday' })
    expect(stored.id).toBeDefined()

    const asked = await call(memoryTools(ctx), 'unsure', { question: 'Who is at Hillside Grammar?', fact: 'Juno attends Hillside Grammar' })
    const settled = await call(memoryTools(noMember), 'answer_question', { id: asked.question_id, fact: 'Juno attends Hillside Grammar' })
    expect(settled.kept).toBe('Juno attends Hillside Grammar')
  })
})

describe('memory questions', () => {
  it('asks rather than files, once, and not about what is already known', async () => {
    const r = await call(memoryTools(ctx), 'unsure', {
      question: "Who attends Hillside Grammar? A tuition notice was in Rowan's mail.", fact: 'Juno attends Hillside Grammar',
    })
    expect(r.asked).toBe(true)
    const again = await call(memoryTools(ctx), 'unsure', { question: 'Who is at Hillside Grammar?', fact: 'Juno attends Hillside Grammar' })
    expect(again.asked).toBe(false)
    expect(again.already_asked).toMatchObject({ question_id: r.question_id })

    await call(memoryTools(ctx), 'remember', { fact: 'bin night is Monday' })
    const known = await call(memoryTools(ctx), 'unsure', { question: 'Is bin night Monday?', fact: 'Bin night is Monday' })
    expect(known.asked).toBe(false)
    expect(known.already_known).toBeDefined()

    expect(await q.openQuestions()).toHaveLength(1)
    expect((await call(memoryTools(ctx), 'recall', {})).memories).toHaveLength(1)
  })

  it("keeps the fact in the family's words on a yes, nothing on a no, and settles each question once", async () => {
    const asked = await call(memoryTools(ctx), 'unsure', { question: 'Who attends Hillside Grammar?', fact: 'Juno attends Hillside Grammar' })
    const yes = await call(memoryTools(ctx), 'answer_question', { id: asked.question_id, fact: 'Juno is in Year 3 at Hillside Grammar' })
    expect(yes.kept).toBe('Juno is in Year 3 at Hillside Grammar')
    const facts = (await call(memoryTools(ctx), 'recall', {})).memories as { fact: string }[]
    expect(facts.map((f) => f.fact)).toEqual(['Juno is in Year 3 at Hillside Grammar'])
    expect((await call(memoryTools(ctx), 'answer_question', { id: asked.question_id, fact: 'again' })).error).toBeDefined()

    const other = await call(memoryTools(ctx), 'unsure', { question: 'Does anyone attend Riverbend College?', fact: 'A family member attends Riverbend College' })
    const no = await call(memoryTools(ctx), 'answer_question', { id: other.question_id })
    expect(no.dismissed).toBe(other.question_id)
    expect((await call(memoryTools(ctx), 'recall', {})).memories).toHaveLength(1)
    expect(await q.openQuestions()).toHaveLength(0)
  })

  it('retires the Known fact a yes corrects, and says so', async () => {
    const old = await call(memoryTools(ctx), 'remember', { fact: 'Ada wears size 7 shoes' })
    const asked = await call(memoryTools(ctx), 'unsure', { question: 'Is Ada in size 8 shoes now?', fact: 'Ada wears size 8 shoes' })
    expect(asked.asked).toBe(true)
    const yes = await call(memoryTools(ctx), 'answer_question', { id: asked.question_id, fact: 'Ada now wears size 8 shoes' })
    expect(yes).toEqual({ kept: 'Ada now wears size 8 shoes', memory_id: expect.any(Number), replaced: old.id })
    const facts = (await call(memoryTools(ctx), 'recall', {})).memories as { fact: string }[]
    expect(facts.map((f) => f.fact)).toEqual(['Ada now wears size 8 shoes'])
  })
})

describe('web search', () => {
  const fetchMock = vi.fn()
  beforeEach(() => { vi.stubGlobal('fetch', fetchMock); fetchMock.mockReset() })
  afterEach(() => vi.unstubAllGlobals())

  it('says so when no key is configured', async () => {
    delete process.env.TAVILY_API_KEY
    expect(String((await call(searchTools, 'web_search', { query: 'x', depth: 'basic' })).error)).toContain('TAVILY_API_KEY')
  })

  it('returns the answer and trimmed extracts', async () => {
    process.env.TAVILY_API_KEY = 'tvly'
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ answer: 'It is 21 degrees.', results: [{ title: 'T', url: 'u', content: 'x'.repeat(900) }] }),
    })
    const r = await call(searchTools, 'web_search', { query: 'weather', depth: 'advanced' })
    expect(r.answer).toBe('It is 21 degrees.')
    expect((r.results as { extract: string }[])[0].extract).toHaveLength(600)
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)).search_depth).toBe('advanced')
  })

  it('reports a failed search with its status', async () => {
    process.env.TAVILY_API_KEY = 'tvly'
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => 'bad key' })
    expect(String((await call(searchTools, 'web_search', { query: 'x', depth: 'basic' })).error)).toContain('401')
  })

  it('copes with a response that has no answer or results', async () => {
    process.env.TAVILY_API_KEY = 'tvly'
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) })
    const r = await call(searchTools, 'web_search', { query: 'x', depth: 'basic' })
    expect(r.answer).toBeNull()
    expect(r.results).toEqual([])
  })
})
