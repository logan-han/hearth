import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { PGlite } from '@electric-sql/pglite'
import { freshDb, closeDb } from './helpers/db'
import { recentActivity } from '@/lib/db/queries'
import type { ToolContext } from '@/lib/tools/context'

const { moneyTools, findCategory, findAccount } = await import('@/lib/tools/money')
const { buildTools } = await import('@/lib/tools')
const ps = await import('@/lib/providers/pocketsmith')

/**
 * The writes, against a PocketSmith that keeps what it is sent: every request
 * is noted with its method, path and body, so each test says exactly what
 * went to PocketSmith, and what did not.
 */
const fetchMock = vi.fn()
let client: PGlite
let ctx: ToolContext

const NOW = new Date('2026-08-27T02:00:00Z') // 27 Aug, midday in Melbourne

/** Through the tool's own schema first, as the AI SDK hands a call over, so defaults apply. */
const call = (name: string, args: unknown) => {
  const tools = moneyTools(ctx) as Record<string, { execute: unknown; inputSchema: { parse: (a: unknown) => unknown } }>
  const parsed = tools[name].inputSchema.parse(args)
  return (tools[name].execute as (a: unknown, o: unknown) => Promise<Record<string, unknown>>)(parsed, {})
}

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })
const refusal = (status: number, body: string) => ({ ok: false, status, text: async () => body })

type Raw = Record<string, unknown>
type Sent = { method: string; path: string; body: Raw | null }

const CATEGORIES = [
  {
    id: 10, title: 'Food', refund_behaviour: 'credits_are_refunds',
    children: [
      { id: 11, title: 'Groceries', refund_behaviour: 'credits_are_refunds', children: [] },
      { id: 12, title: 'Other', children: [] },
    ],
  },
  { id: 20, title: 'Transport', refund_behaviour: 'credits_are_refunds', children: [{ id: 21, title: 'Other', children: [] }] },
  { id: 30, title: 'Transfers', is_transfer: true, children: [] },
  { id: 40, title: 'Home Improvement', children: [] },
  { id: 50, title: 'Salary', refund_behaviour: 'debits_are_deductions', children: [] },
]
const flat = (list: Raw[]): Raw[] => list.flatMap((c) => [c, ...flat((c.children as Raw[] | undefined) ?? [])])
const categoryRaw = (id: unknown) => flat(CATEGORIES).find((c) => c.id === Number(id)) ?? null

const ACCOUNTS = [
  { id: 501, name: 'Cash', type: 'cash', currency_code: 'aud' },
  { id: 502, name: 'NAB Everyday', type: 'bank', currency_code: 'aud' },
  { id: 503, name: 'NAB Saver', type: 'bank', currency_code: 'aud' },
]
const accountRaw = (id: number) => ({ id, name: ACCOUNTS.find((a) => a.id === id)!.name })

let sent: Sent[]
let stored: Map<number, Raw>
let rules: Raw[]
let postFails: Error | null

const writes = () => sent.filter((s) => s.method !== 'GET')

function serve() {
  fetchMock.mockImplementation(async (input: URL, init?: RequestInit) => {
    const url = new URL(String(input))
    const path = url.pathname.replace(/^\/v2/, '')
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Raw) : null
    sent.push({ method, path, body })
    if (method === 'POST' && postFails) throw postFails

    if (path === '/me') return json({ id: 42 })
    if (path === '/users/42/categories') return json(CATEGORIES)
    if (path === '/users/42/transaction_accounts') return json(ACCOUNTS)
    if (path === '/users/42/category_rules') return json(rules)

    const one = path.match(/^\/transactions\/(\d+)$/)
    if (one) {
      const t = stored.get(Number(one[1]))
      if (!t) return refusal(404, '{"error":"Not found"}')
      if (method === 'PUT' && body) {
        if ('category_id' in body) t.category = body.category_id === '' ? null : categoryRaw(body.category_id)
        if ('note' in body) t.note = body.note
        if ('labels' in body) t.labels = body.labels ? String(body.labels).split(',') : []
        if ('payee' in body) t.payee = body.payee
        if ('is_transfer' in body) t.is_transfer = body.is_transfer
        if ('needs_review' in body) t.needs_review = body.needs_review
      }
      return json(t)
    }

    const inAccount = path.match(/^\/transaction_accounts\/(\d+)\/transactions$/)
    if (inAccount && method === 'POST' && body) {
      const id = 1000 + stored.size
      const t: Raw = {
        id, date: body.date, payee: body.payee, amount: body.amount,
        category: body.category_id ? categoryRaw(body.category_id) : null,
        transaction_account: accountRaw(Number(inAccount[1])),
        note: body.note ?? null,
        labels: body.labels ? String(body.labels).split(',') : [],
        is_transfer: Boolean(body.is_transfer), needs_review: false,
      }
      stored.set(id, t)
      return json(t)
    }
    if (inAccount) {
      const [from, to] = [url.searchParams.get('start_date')!, url.searchParams.get('end_date')!]
      return json(
        [...stored.values()].filter(
          (t) => (t.transaction_account as Raw).id === Number(inAccount[1]) && String(t.date) >= from && String(t.date) <= to,
        ),
      )
    }

    const newRule = path.match(/^\/categories\/(\d+)\/category_rules$/)
    if (newRule && method === 'POST' && body) {
      const c = categoryRaw(newRule[1])!
      const rule = { id: 901, payee_matches: body.payee_matches, category: { id: c.id, title: c.title } }
      rules.push(rule)
      return json(rule)
    }
    throw new Error(`unexpected PocketSmith call: ${method} ${path}`)
  })
}

beforeEach(async () => {
  vi.clearAllMocks()
  process.env.TOKEN_ENC_KEY = 'a'.repeat(64)
  process.env.POCKETSMITH_DEVELOPER_KEY = 'ps-key'
  ps.resetUserCache()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  client = (await freshDb()).client
  ctx = { member: null, memberName: 'Rowan', now: NOW }
  sent = []
  postFails = null
  stored = new Map<number, Raw>([
    [7, { id: 7, date: '2026-08-03', payee: 'BUNNINGS 123', amount: -42.5, category: null, transaction_account: accountRaw(502), note: null, labels: ['house'], is_transfer: false, needs_review: true }],
    [8, { id: 8, date: '2026-08-04', payee: 'Coles', amount: -80, category: categoryRaw(11), transaction_account: accountRaw(502), note: 'weekly shop', labels: [], is_transfer: false, needs_review: false }],
    [9, { id: 9, date: '2026-08-05', payee: 'Move to savings', amount: -500, category: categoryRaw(30), transaction_account: accountRaw(502), note: null, labels: [], is_transfer: false, needs_review: false }],
    [10, { id: 10, date: '2026-08-27', payee: 'School fete', amount: -12.35, category: null, transaction_account: accountRaw(501), note: null, labels: [], is_transfer: false, needs_review: false }],
  ])
  rules = [
    { id: 900, payee_matches: 'Coles', category: { id: 11, title: 'Groceries' } },
    { id: 902, payee_matches: 'Shell', category: { id: 99, title: 'Fuel' } },
    { id: 903, payee_matches: 'Mystery', category: null },
  ]
  serve()
})
afterEach(async () => { vi.unstubAllGlobals(); await closeDb(client) })

describe('list_categories', () => {
  it('names every category the way the writes take it, with its side of the ledger and whether it is a transfer', async () => {
    const r = await call('list_categories', {})
    expect(r.categories).toEqual([
      { category: 'Food', kind: 'expense' },
      { category: 'Food > Groceries', kind: 'expense' },
      { category: 'Food > Other' },
      { category: 'Transport', kind: 'expense' },
      { category: 'Transport > Other' },
      { category: 'Transfers', transfer: true },
      { category: 'Home Improvement' },
      { category: 'Salary', kind: 'income' },
    ])
  })

  it('surfaces a provider error instead of throwing', async () => {
    fetchMock.mockImplementation(async (url: URL) => (String(url).endsWith('/me') ? json({ id: 42 }) : refusal(500, 'down')))
    expect(String((await call('list_categories', {})).error)).toContain('PocketSmith API 500')
  })
})

describe('naming a category or an account', () => {
  const categories = () => ps.listCategories()

  it('takes a title or a whole path, case and spacing aside', async () => {
    const all = await categories()
    expect(findCategory(all, '  home   IMPROVEMENT ')).toEqual({ category: expect.objectContaining({ id: 40 }) })
    expect(findCategory(all, 'food>other')).toEqual({ category: expect.objectContaining({ id: 12 }) })
    expect(findCategory(all, 'Transport  >  Other')).toEqual({ category: expect.objectContaining({ id: 21 }) })
  })

  it('refuses a title two categories share, naming both as they must be given', async () => {
    const r = findCategory(await categories(), 'other')
    expect(r).toEqual({ error: 'More than one PocketSmith category is called "other": Food > Other; Transport > Other. Name it with the ones above it, as written here.' })
  })

  it('never stretches a name to the nearest category, but says which are near, or else what there is', async () => {
    const all = await categories()
    expect(findCategory(all, 'grocer')).toEqual({ error: 'No PocketSmith category is called "grocer". Nearest: Food > Groceries.' })
    expect(String((findCategory(all, 'Pets') as { error: string }).error)).toBe(
      'No PocketSmith category is called "Pets". Its categories: Food; Food > Groceries; Food > Other; Transport; Transport > Other; Transfers; Home Improvement; Salary.',
    )
    expect(findCategory([], 'Pets')).toEqual({ error: 'No PocketSmith category is called "Pets". Its categories: none.' })
    expect(findCategory(all, '   ')).toEqual({ error: 'Name a category.' })
  })

  it('takes an account by its whole name, or by part of one name alone', async () => {
    const accounts = await ps.listTransactionAccounts()
    expect(findAccount(accounts, 'nab saver')).toEqual({ account: { id: 503, name: 'NAB Saver', type: 'bank', currency: 'aud' } })
    expect(findAccount(accounts, 'everyday')).toEqual({ account: expect.objectContaining({ id: 502 }) })
    expect(findAccount(accounts, 'nab')).toEqual({ error: '"nab" could be any of these PocketSmith accounts: NAB Everyday; NAB Saver. Give the whole name.' })
    expect(findAccount(accounts, 'Amex')).toEqual({ error: 'No PocketSmith account is called "Amex". Its accounts: Cash; NAB Everyday; NAB Saver.' })
    expect(findAccount(accounts, ' ')).toEqual({ error: 'No PocketSmith account is called "". Its accounts: Cash; NAB Everyday; NAB Saver.' })
    expect(findAccount([], 'Cash')).toEqual({ error: 'No PocketSmith account is called "Cash". Its accounts: none.' })
  })
})

describe('update_transaction', () => {
  it('files a transaction under a category, sending that alone, and says what it was', async () => {
    const r = await call('update_transaction', { id: 7, category: 'home improvement' })
    expect(writes()).toEqual([{ method: 'PUT', path: '/transactions/7', body: { category_id: 40 } }])
    expect(r).toEqual({
      id: 7,
      changed: ['category'],
      was: { category: 'Uncategorised' },
      transaction: { id: 7, date: '2026-08-03', payee: 'BUNNINGS 123', amount: '-$42.50', category: 'Home Improvement', account: 'NAB Everyday', labels: ['house'], needs_review: true },
    })
  })

  it('leaves a transaction uncategorised for a null category', async () => {
    const r = await call('update_transaction', { id: 8, category: null })
    expect(writes()).toEqual([{ method: 'PUT', path: '/transactions/8', body: { category_id: '' } }])
    expect(r).toMatchObject({ changed: ['category'], was: { category: 'Groceries' }, transaction: { category: 'Uncategorised' } })
    // A null category asks nothing of the category list.
    expect(sent.some((s) => s.path.endsWith('/categories'))).toBe(false)
  })

  it('refuses a category it cannot name exactly, and changes nothing', async () => {
    expect(String((await call('update_transaction', { id: 7, category: 'other' })).error)).toContain('Food > Other; Transport > Other')
    expect(String((await call('update_transaction', { id: 7, category: 'grocer' })).error)).toContain('Nearest: Food > Groceries')
    expect(writes()).toEqual([])
  })

  it('writes, replaces and clears the note, saying what it held', async () => {
    expect(await call('update_transaction', { id: 7, note: 'new gate latch' })).toMatchObject({ changed: ['note'], was: { note: null }, transaction: { note: 'new gate latch' } })
    expect(await call('update_transaction', { id: 8, note: 'fortnightly shop' })).toMatchObject({ was: { note: 'weekly shop' } })
    const cleared = await call('update_transaction', { id: 8, note: null })
    expect(cleared).toMatchObject({ changed: ['note'], was: { note: 'fortnightly shop' } })
    expect(cleared.transaction).not.toHaveProperty('note')
    expect(writes().map((w) => w.body)).toEqual([{ note: 'new gate latch' }, { note: 'fortnightly shop' }, { note: '' }])
  })

  it('puts labels on beside the rest and takes them off, case aside, keeping a label as it was first spelt', async () => {
    const r = await call('update_transaction', { id: 7, add_labels: [' garden ', 'HOUSE'] })
    expect(writes()[0].body).toEqual({ labels: 'house,garden' })
    expect(r).toMatchObject({ changed: ['labels'], was: { labels: ['house'] }, transaction: { labels: ['house', 'garden'] } })
    const off = await call('update_transaction', { id: 7, remove_labels: ['House'] })
    expect(writes()[1].body).toEqual({ labels: 'garden' })
    expect(off).toMatchObject({ was: { labels: ['house', 'garden'] }, transaction: { labels: ['garden'] } })
    await call('update_transaction', { id: 7, remove_labels: ['garden'] })
    expect(writes()[2].body).toEqual({ labels: '' })
  })

  it('refuses a label holding a comma, or a blank one, before asking PocketSmith anything', async () => {
    expect(String((await call('update_transaction', { id: 7, add_labels: ['school, fees'] })).error)).toBe(
      'PocketSmith keeps labels apart with commas, so "school, fees" cannot be one: give each label on its own.',
    )
    expect((await call('update_transaction', { id: 7, remove_labels: [' '] })).error).toBe('A label cannot be blank.')
    expect(sent).toEqual([])
  })

  it('renames the payee, marks a transfer, and marks it reviewed, all in one change', async () => {
    const r = await call('update_transaction', { id: 7, payee: '  Bunnings  ', transfer: true, needs_review: false })
    expect(writes()).toEqual([{ method: 'PUT', path: '/transactions/7', body: { payee: 'Bunnings', is_transfer: true, needs_review: false } }])
    expect(r).toMatchObject({
      changed: ['payee', 'transfer', 'needs_review'],
      was: { payee: 'BUNNINGS 123', transfer: false, needs_review: true },
      transaction: { payee: 'Bunnings', transfer: true },
    })
    expect(r.transaction).not.toHaveProperty('needs_review')
  })

  it('refuses a blank payee', async () => {
    expect((await call('update_transaction', { id: 7, payee: '  ' })).error).toBe('A payee cannot be blank.')
    expect(sent).toEqual([])
  })

  it('changes nothing, and says so, when everything asked is already so', async () => {
    const r = await call('update_transaction', {
      id: 8, category: 'Food > Groceries', note: 'weekly shop', add_labels: [], remove_labels: ['none here'], payee: 'Coles', transfer: false, needs_review: false,
    })
    expect(r).toMatchObject({ skipped: true, id: 8, reason: 'It is already so, so nothing was changed.', transaction: { payee: 'Coles', category: 'Groceries' } })
    // A label already there, spelt another way, is the same label.
    expect(await call('update_transaction', { id: 7, add_labels: ['HOUSE'] })).toMatchObject({ skipped: true, transaction: { labels: ['house'] } })
    expect(writes()).toEqual([])
  })

  it('says a transaction its category keeps a transfer is still one, whatever its own marking', async () => {
    const r = await call('update_transaction', { id: 9, transfer: false })
    expect(r).toMatchObject({ skipped: true, transaction: { transfer: true } })
    expect(String(r.still_a_transfer)).toBe('Its category, Transfers, is a transfer category, so summaries still leave it out: file it under another category for it to count.')
    // Filed elsewhere, it counts, and nothing more is said.
    const moved = await call('update_transaction', { id: 9, category: 'Home Improvement', transfer: false })
    expect(moved).toMatchObject({ changed: ['category'] })
    expect(moved).not.toHaveProperty('still_a_transfer')
    expect(moved.transaction).not.toHaveProperty('transfer')
  })

  it('needs something to change', async () => {
    expect(String((await call('update_transaction', { id: 7 })).error)).toMatch(/^Nothing to change/)
    expect(sent).toEqual([])
  })

  it('says plainly when there is no such transaction', async () => {
    expect((await call('update_transaction', { id: 404, note: 'x' })).error).toBe('PocketSmith has no transaction 404: take the id from list_transactions.')
    expect(writes()).toEqual([])
  })

  it('surfaces any other refusal as an error result', async () => {
    fetchMock.mockImplementation(async (input: URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      if (path.endsWith('/me')) return json({ id: 42 })
      return init?.method === 'PUT' ? refusal(422, '{"error":"Note is too long"}') : json(stored.get(7))
    })
    expect(String((await call('update_transaction', { id: 7, note: 'x' })).error)).toBe('PocketSmith API 422 on /v2/transactions/7: {"error":"Note is too long"}')
  })
})

describe('add_transaction', () => {
  it('records cash spent today by default, below zero, with its category, note and labels', async () => {
    const r = await call('add_transaction', {
      account: 'cash', payee: ' Bakery ', amount: 12.345, category: 'groceries', note: ' sausage rolls ', labels: ['fete ', 'school'],
    })
    expect(writes()).toEqual([
      {
        method: 'POST',
        path: '/transaction_accounts/501/transactions',
        body: { payee: 'Bakery', amount: -12.35, date: '2026-08-27', category_id: 11, note: 'sausage rolls', labels: 'fete,school' },
      },
    ])
    expect(r).toEqual({
      id: 1004,
      account: 'Cash',
      transaction: { id: 1004, date: '2026-08-27', payee: 'Bakery', amount: '-$12.35', category: 'Groceries', account: 'Cash', note: 'sausage rolls', labels: ['fete', 'school'] },
    })
  })

  it('records money received above zero, and a transfer as one, on the day asked', async () => {
    await call('add_transaction', { account: 'NAB Saver', payee: 'Sold the pram', amount: 150, direction: 'received', date: '2026-08-20', transfer: true })
    expect(writes()[0].body).toEqual({ payee: 'Sold the pram', amount: 150, date: '2026-08-20', is_transfer: true })
  })

  it('adds nothing when that account already has the same payee and amount that day, unless told it is another', async () => {
    const again = await call('add_transaction', { account: 'Cash', payee: 'school FETE', amount: 12.35 })
    expect(again).toMatchObject({
      skipped: true,
      id: 10,
      reason: 'Cash already has School fete, -$12.35, on 2026-08-27, so nothing was added. If this is a second one, add it with another: true.',
    })
    expect(writes()).toEqual([])
    // Only that day in that account was read for it.
    const looked = sent.find((s) => s.path === '/transaction_accounts/501/transactions')
    expect(looked).toBeDefined()

    const second = await call('add_transaction', { account: 'Cash', payee: 'School fete', amount: 12.35, another: true })
    expect(second).toMatchObject({ id: 1004, account: 'Cash' })
    expect(writes()).toHaveLength(1)
  })

  it('adds one that differs in amount or day', async () => {
    expect(await call('add_transaction', { account: 'Cash', payee: 'School fete', amount: 12.3 })).toHaveProperty('id', 1004)
    expect(await call('add_transaction', { account: 'Cash', payee: 'School fete', amount: 12.35, date: '2026-08-26' })).toHaveProperty('id', 1005)
  })

  it('refuses an account or a category it cannot name, and adds nothing', async () => {
    expect(String((await call('add_transaction', { account: 'nab', payee: 'x', amount: 1 })).error)).toContain('NAB Everyday; NAB Saver')
    expect(String((await call('add_transaction', { account: 'Cash', payee: 'x', amount: 1, category: 'Pets' })).error)).toMatch(/^No PocketSmith category is called "Pets"/)
    expect(writes()).toEqual([])
  })

  it('refuses a blank payee, a label with a comma, and a date in any other form', async () => {
    expect(String((await call('add_transaction', { account: 'Cash', payee: ' ', amount: 1 })).error)).toMatch(/payee cannot be blank/)
    expect(String((await call('add_transaction', { account: 'Cash', payee: 'x', amount: 1, labels: ['a,b'] })).error)).toContain('"a,b" cannot be one')
    expect(() => call('add_transaction', { account: 'Cash', payee: 'x', amount: 1, date: '27/08/2026' })).toThrow()
    expect(() => call('add_transaction', { account: 'Cash', payee: 'x', amount: -5 })).toThrow()
    expect(sent).toEqual([])
  })

  it('says a request that ran out of time may have gone through, rather than that it failed', async () => {
    postFails = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    const r = await call('add_transaction', { account: 'Cash', payee: 'Bakery', amount: 5 })
    expect(r).toEqual({ error: 'It took too long to be confirmed, so it may or may not have gone through. Check before trying it again.', maybe_done: true })
  })

  it('surfaces a refusal as an error result', async () => {
    postFails = new Error('PocketSmith API 422 on /v2/transaction_accounts/501/transactions: {"error":"Date is invalid"}')
    expect(await call('add_transaction', { account: 'Cash', payee: 'Bakery', amount: 5 })).toEqual({
      error: 'PocketSmith API 422 on /v2/transaction_accounts/501/transactions: {"error":"Date is invalid"}',
    })
  })
})

describe('add_category_rule', () => {
  it('files a payee under a category from now on and, by default, the uncategorised ones already there', async () => {
    const r = await call('add_category_rule', { payee_matches: ' Woolworths ', category: 'groceries' })
    expect(writes()).toEqual([
      {
        method: 'POST',
        path: '/categories/11/category_rules',
        body: { category_id: 11, payee_matches: 'Woolworths', apply_to_uncategorised: true, apply_to_all: false },
      },
    ])
    expect(r).toEqual({
      rule_id: 901,
      payee_matches: 'Woolworths',
      category: 'Food > Groceries',
      files: 'every match from now on, and those already there with no category',
    })
  })

  it('reaches every match already there, or none of them, as asked', async () => {
    expect(await call('add_category_rule', { payee_matches: 'Aldi', category: 'Groceries', apply_to: 'all' })).toMatchObject({
      files: 'every match from now on, and every one already there, whatever it was filed under',
    })
    rules.pop()
    expect(await call('add_category_rule', { payee_matches: 'IGA', category: 'Groceries', apply_to: 'new_only' })).toMatchObject({ files: 'every match from now on' })
    expect(writes().map((w) => [w.body?.apply_to_uncategorised, w.body?.apply_to_all])).toEqual([[true, true], [false, false]])
  })

  it('adds nothing for words PocketSmith already files under that category', async () => {
    const r = await call('add_category_rule', { payee_matches: 'COLES', category: 'Food > Groceries' })
    expect(r).toEqual({ skipped: true, rule_id: 900, reason: 'PocketSmith already files payees matching "Coles" under Food > Groceries, so no rule was added.' })
    expect(writes()).toEqual([])
  })

  it('refuses words already filed under another category, which only PocketSmith can change', async () => {
    expect((await call('add_category_rule', { payee_matches: 'coles', category: 'Food > Other' })).error).toBe(
      'PocketSmith already files payees matching "Coles" under Food > Groceries. A rule cannot be changed from here: change or remove that one in PocketSmith first.',
    )
    // A rule whose category is no longer listed is named as the rule names it, or not at all.
    expect(String((await call('add_category_rule', { payee_matches: 'Shell', category: 'Transport' })).error)).toContain('under Fuel.')
    expect(String((await call('add_category_rule', { payee_matches: 'mystery', category: 'Transport' })).error)).toContain('under another category.')
    expect(writes()).toEqual([])
  })

  it('refuses blank words or a category it cannot name', async () => {
    expect((await call('add_category_rule', { payee_matches: '  ', category: 'Groceries' })).error).toBe('Give the words to look for in the payee.')
    expect(String((await call('add_category_rule', { payee_matches: 'Aldi', category: 'other' })).error)).toContain('More than one')
    expect(writes()).toEqual([])
  })

  it('says a rule that ran out of time may have been made', async () => {
    postFails = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    expect(await call('add_category_rule', { payee_matches: 'Aldi', category: 'Groceries' })).toMatchObject({ maybe_done: true })
  })
})

describe('list_transactions, for the writes', () => {
  const serveFeed = () =>
    fetchMock.mockImplementation(async (url: URL) =>
      String(url).endsWith('/me')
        ? json({ id: 42 })
        : json([
            { id: 1, date: '2026-08-03', payee: 'Bunnings', amount: -42.5, category: null, needs_review: true },
            { id: 2, date: '2026-08-04', payee: 'Coles', amount: -80, category: { id: 11, title: 'Groceries' } },
            { id: 3, date: '2026-08-05', payee: 'Kmart', amount: -20, category: null },
          ]),
    )

  it('narrows to those with no category, or to those still to review, and marks the latter', async () => {
    serveFeed()
    const bare = await call('list_transactions', { only: 'uncategorised' })
    expect(bare).toMatchObject({ only: 'uncategorised', matched: 2 })
    expect((bare.transactions as { id: number }[]).map((t) => t.id)).toEqual([3, 1])
    const review = await call('list_transactions', { only: 'needs_review' })
    expect(review.transactions).toEqual([
      { id: 1, date: '2026-08-03', payee: 'Bunnings', amount: '-$42.50', category: 'Uncategorised', account: null, needs_review: true },
    ])
  })
})

describe('the pocketsmith client, writing', () => {
  it('sends a write as JSON with its method, and a read with neither', async () => {
    await ps.getTransaction(7)
    await ps.updateTransaction(7, { note: 'hi' })
    const [get, put] = fetchMock.mock.calls.map(([, init]) => init as RequestInit)
    expect(get.method).toBeUndefined()
    expect((get.headers as Record<string, string>)['content-type']).toBeUndefined()
    expect(put).toMatchObject({ method: 'PUT', body: '{"note":"hi"}', headers: { 'X-Developer-Key': 'ps-key', 'content-type': 'application/json' } })
  })

  it('reads one account alone when asked, and every account otherwise', async () => {
    await ps.listTransactions({ startDate: '2026-08-27', endDate: '2026-08-27', accountId: 501 })
    expect(sent.map((s) => s.path)).toContain('/transaction_accounts/501/transactions')
  })

  it('keeps the status of a refusal', async () => {
    const err = await ps.getTransaction(404).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ps.PocketSmithError)
    expect(err).toMatchObject({ status: 404, name: 'PocketSmithError' })
  })

  it('reads a rule with no category as filed nowhere', async () => {
    expect((await ps.listCategoryRules()).at(-1)).toEqual({ id: 903, payeeMatches: 'Mystery', categoryId: null, category: null })
  })
})

describe('the record of what was changed', () => {
  const run = async (name: string, args: unknown) => {
    const tools = buildTools(ctx) as unknown as Record<string, { execute: (a: unknown, o: unknown) => Promise<unknown>; inputSchema: { parse: (a: unknown) => unknown } }>
    return tools[name].execute(tools[name].inputSchema.parse(args), {})
  }

  it('keeps each change that went through, and nothing for one that changed nothing or failed', async () => {
    await run('update_transaction', { id: 7, category: 'Home Improvement', note: 'gate latch' })
    await run('update_transaction', { id: 7, category: 'Home Improvement' })
    await run('update_transaction', { id: 7, category: 'Pets' })
    await run('add_transaction', { account: 'Cash', payee: 'Bakery', amount: 5 })
    await run('add_transaction', { account: 'Cash', payee: 'Bakery', amount: 5 })
    await run('add_category_rule', { payee_matches: 'Woolworths', category: 'Groceries' })
    await run('add_category_rule', { payee_matches: 'Woolworths', category: 'Groceries' })
    expect((await recentActivity()).map((a) => a.summary)).toEqual([
      'had PocketSmith file payees matching "Woolworths" under Food > Groceries',
      'added "Bakery", -$5.00, to Cash in PocketSmith',
      'changed "BUNNINGS 123" of 2026-08-03 in PocketSmith: category to Home Improvement, note',
    ])
  })
})
