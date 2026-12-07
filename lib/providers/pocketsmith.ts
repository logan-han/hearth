import { deadline, unconfirmedOnTimeout } from '../deadline'

/**
 * PocketSmith (https://developers.pocketsmith.com). Categorised transactions
 * and budgets across every account the household has connected there, which is
 * what makes "what did we spend on groceries" answerable. A developer key
 * reaches all of one account, so the same key that reads it files
 * transactions, keeps their notes and labels, and adds category rules.
 */
const BASE = 'https://api.pocketsmith.com/v2'

/** The API rejects anything outside this range outright. */
const MIN_PAGE = 10
const MAX_PAGE = 1000
/** The most one read pages through: five of the largest pages. */
export const MAX_TRANSACTIONS = 5000

export type PsAccount = {
  id: number
  name: string
  type: string
  balance: number | null
  currency: string
  balanceDate: string | null
}

export type PsTransaction = {
  id: number
  date: string
  payee: string
  amount: number
  category: string | null
  categoryId: number | null
  account: string | null
  note: string | null
  memo: string | null
  /** The labels the household put on it in PocketSmith. */
  labels: string[]
  /** The bank's own wording, before PocketSmith tidied it into the payee. */
  originalPayee: string | null
  isTransfer: boolean
  /** PocketSmith marks whole categories as transfer buckets (e.g. "Transfers"). */
  categoryIsTransfer: boolean
  /**
   * Which side of the ledger the category keeps, in PocketSmith's own terms.
   * A category whose debits are deductions is income: a tax payment filed
   * there comes off income, and is not spend. A category whose credits are
   * refunds is expense: a rebate filed there comes off the spend. Null for a
   * transaction with no category, or one whose category says neither.
   */
  categoryKind: 'income' | 'expense' | null
  needsReview: boolean
}

export type PsBudgetSide = {
  totalActual: number
  totalForecast: number
  currency: string
}

export type PsCategory = {
  id: number
  title: string
  /** Its title under those of the categories above it, outermost first: "Food > Groceries". */
  path: string
  isTransfer: boolean
  kind: PsTransaction['categoryKind']
}

/** Where a transaction is kept: one account can hold several, a card and its offset, say. */
export type PsTransactionAccount = {
  id: number
  name: string
  type: string
  currency: string
}

export type PsCategoryRule = {
  id: number
  payeeMatches: string
  categoryId: number | null
  category: string | null
}

/** A change to one transaction: what is left out stays as it is, and a null category leaves it uncategorised. */
export type PsTransactionChange = {
  categoryId?: number | null
  note?: string
  labels?: string[]
  payee?: string
  isTransfer?: boolean
  needsReview?: boolean
}

/** Which transactions already there a new category rule files as well as those to come. */
export type RuleReach = 'uncategorised' | 'all' | 'new_only'

/** Joins a category's title to those of the categories above it. */
const CATEGORY_PATH = ' > '

/** A request PocketSmith turned down, with the status it answered. */
export class PocketSmithError extends Error {
  constructor(message: string, public status: number) {
    super(message)
    this.name = 'PocketSmithError'
  }
}

/** The shapes PocketSmith answers in, as far as Hearth reads them. */
type RawCategory = {
  id: number
  title: string
  is_transfer?: boolean | null
  refund_behaviour?: string | null
  children?: RawCategory[] | null
}

type RawTransaction = {
  id: number
  date: string
  payee: string
  amount: number
  category?: RawCategory | null
  transaction_account?: { name?: string | null } | null
  note?: string | null
  memo?: string | null
  labels?: unknown
  original_payee?: string | null
  is_transfer?: boolean | null
  needs_review?: boolean | null
}

type RawRule = { id: number; payee_matches: string; category?: { id: number; title: string } | null }

/** A request that changes something, and what it sends. */
type Write = { method: 'PUT' | 'POST'; body: Record<string, unknown> }

export function pocketsmithConfigured(): boolean {
  return Boolean(process.env.POCKETSMITH_DEVELOPER_KEY)
}

async function api<T>(path: string, params: Record<string, string> = {}, write?: Write): Promise<T> {
  const key = process.env.POCKETSMITH_DEVELOPER_KEY
  if (!key) throw new Error('PocketSmith is not configured (POCKETSMITH_DEVELOPER_KEY missing).')

  const url = new URL(`${BASE}${path}`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)

  const res = await fetch(url, {
    ...(write ? { method: write.method, body: JSON.stringify(write.body) } : {}),
    headers: { 'X-Developer-Key': key, accept: 'application/json', ...(write ? { 'content-type': 'application/json' } : {}) },
    signal: deadline(),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new PocketSmithError(`PocketSmith API ${res.status} on ${url.pathname}: ${body.slice(0, 200)}`, res.status)
  }
  return (await res.json()) as T
}

let cachedUserId: number | null = null

/** The user id prefixes most paths, and never changes for a given key. */
export async function userId(): Promise<number> {
  if (cachedUserId === null) {
    cachedUserId = (await api<{ id: number }>('/me')).id
  }
  return cachedUserId
}

export function resetUserCache(): void {
  cachedUserId = null
}

export async function listAccounts(): Promise<PsAccount[]> {
  const rows = await api<any[]>(`/users/${await userId()}/accounts`)
  return rows.map((a) => ({
    id: a.id,
    name: a.title,
    type: a.type,
    balance: a.current_balance ?? null,
    currency: a.currency_code,
    balanceDate: a.current_balance_date ?? null,
  }))
}

/** Every category, each child after its parent; PocketSmith nests them, and they are named here by their place in it. */
export async function listCategories(): Promise<PsCategory[]> {
  const out: PsCategory[] = []
  const walk = (rows: RawCategory[] | null | undefined, above: string[]) => {
    for (const c of rows ?? []) {
      const path = [...above, c.title]
      out.push({ id: c.id, title: c.title, path: path.join(CATEGORY_PATH), isTransfer: Boolean(c.is_transfer), kind: categoryKind(c.refund_behaviour) })
      walk(c.children, path)
    }
  }
  walk(await api<RawCategory[]>(`/users/${await userId()}/categories`), [])
  return out
}

export async function listTransactionAccounts(): Promise<PsTransactionAccount[]> {
  const rows = await api<{ id: number; name: string; type: string; currency_code: string }[]>(`/users/${await userId()}/transaction_accounts`)
  return rows.map((a) => ({ id: a.id, name: a.name, type: a.type, currency: a.currency_code }))
}

export async function listTransactions(opts: {
  startDate: string
  endDate: string
  limit?: number
  /** One transaction account's alone, rather than every account's. */
  accountId?: number
}): Promise<PsTransaction[]> {
  const limit = Math.min(opts.limit ?? 100, MAX_TRANSACTIONS)
  const perPage = Math.min(Math.max(limit, MIN_PAGE), MAX_PAGE)
  const path = opts.accountId === undefined ? `/users/${await userId()}/transactions` : `/transaction_accounts/${opts.accountId}/transactions`
  const rows: RawTransaction[] = []
  // PocketSmith pages by number, and only the last page comes back short;
  // one page alone would sum a long range as if its first thousand were all.
  for (let page = 1; ; page++) {
    const batch = await api<RawTransaction[]>(path, {
      start_date: opts.startDate,
      end_date: opts.endDate,
      per_page: String(perPage),
      page: String(page),
    })
    rows.push(...batch)
    if (batch.length < perPage || rows.length >= limit) break
  }
  return rows.slice(0, limit).map(toTransaction)
}

function toTransaction(t: RawTransaction): PsTransaction {
  return {
    id: t.id,
    date: t.date,
    payee: t.payee,
    amount: t.amount,
    category: t.category?.title ?? null,
    categoryId: t.category?.id ?? null,
    account: t.transaction_account?.name ?? null,
    note: t.note ?? null,
    memo: t.memo ?? null,
    labels: Array.isArray(t.labels) ? t.labels.filter((l: unknown): l is string => typeof l === 'string') : [],
    originalPayee: t.original_payee ?? null,
    isTransfer: Boolean(t.is_transfer),
    categoryIsTransfer: Boolean(t.category?.is_transfer),
    categoryKind: categoryKind(t.category?.refund_behaviour),
    needsReview: Boolean(t.needs_review),
  }
}

export async function getTransaction(id: number): Promise<PsTransaction> {
  return toTransaction(await api<RawTransaction>(`/transactions/${id}`))
}

/** A change in PocketSmith's words. An empty category_id is how it takes "uncategorised". */
function changeBody(c: PsTransactionChange): Record<string, unknown> {
  return {
    ...(c.categoryId !== undefined ? { category_id: c.categoryId ?? '' } : {}),
    ...(c.note !== undefined ? { note: c.note } : {}),
    ...(c.labels !== undefined ? { labels: c.labels.join(',') } : {}),
    ...(c.payee !== undefined ? { payee: c.payee } : {}),
    ...(c.isTransfer !== undefined ? { is_transfer: c.isTransfer } : {}),
    ...(c.needsReview !== undefined ? { needs_review: c.needsReview } : {}),
  }
}

/**
 * Set what is given on one transaction, and hand it back as it now stands.
 * Each field is set outright, so making the same change twice leaves it as
 * once: a request that ran out of time can be checked and made again.
 */
export async function updateTransaction(id: number, change: PsTransactionChange): Promise<PsTransaction> {
  return toTransaction(await api<RawTransaction>(`/transactions/${id}`, {}, { method: 'PUT', body: changeBody(change) }))
}

/** Add one transaction to a transaction account; the amount is signed, money out below zero. */
export async function createTransaction(
  accountId: number,
  { payee, amount, date, ...rest }: { payee: string; amount: number; date: string } & Omit<PsTransactionChange, 'payee'>,
): Promise<PsTransaction> {
  const raw = await unconfirmedOnTimeout(() =>
    api<RawTransaction>(`/transaction_accounts/${accountId}/transactions`, {}, {
      method: 'POST',
      body: { payee, amount, date, ...changeBody(rest) },
    }),
  )
  return toTransaction(raw)
}

function toRule(r: RawRule): PsCategoryRule {
  return { id: r.id, payeeMatches: r.payee_matches, categoryId: r.category?.id ?? null, category: r.category?.title ?? null }
}

export async function listCategoryRules(): Promise<PsCategoryRule[]> {
  return (await api<RawRule[]>(`/users/${await userId()}/category_rules`)).map(toRule)
}

/** File every payee that matches under one category from now on, and those already there as `reach` says. */
export async function createCategoryRule(input: { categoryId: number; payeeMatches: string; reach: RuleReach }): Promise<PsCategoryRule> {
  const raw = await unconfirmedOnTimeout(() =>
    api<RawRule>(`/categories/${input.categoryId}/category_rules`, {}, {
      method: 'POST',
      body: {
        category_id: input.categoryId,
        payee_matches: input.payeeMatches,
        apply_to_uncategorised: input.reach !== 'new_only',
        apply_to_all: input.reach === 'all',
      },
    }),
  )
  return toRule(raw)
}

/** PocketSmith's refund_behaviour, read as the side a category keeps. */
function categoryKind(behaviour: unknown): PsTransaction['categoryKind'] {
  if (behaviour === 'debits_are_deductions') return 'income'
  if (behaviour === 'credits_are_refunds') return 'expense'
  return null
}

export async function budgetSummary(opts: {
  startDate: string
  endDate: string
}): Promise<{ income: PsBudgetSide; expense: PsBudgetSide }> {
  const raw = await api<any>(`/users/${await userId()}/budget_summary`, {
    period: 'months',
    interval: '1',
    start_date: opts.startDate,
    end_date: opts.endDate,
  })
  const side = (s: any): PsBudgetSide => ({
    totalActual: s?.total_actual_amount ?? 0,
    totalForecast: s?.total_forecast_amount ?? 0,
    currency: s?.currency_code ?? 'aud',
  })
  return { income: side(raw?.income), expense: side(raw?.expense) }
}

export type PsCategoryBudget = {
  title: string
  actual: number
  /**
   * What PocketSmith allows for the period, which is the budget after any
   * rollover: a category overspent in earlier months can be allowed nothing
   * this month while still being budgeted, so a zero here never means
   * unbudgeted on its own. `budgeted` says that.
   */
  forecast: number
  overBy: number
  underBy: number
  from: string
  to: string
  /** Whether the category has a budget at all, in PocketSmith's own words. */
  budgeted: boolean
}

/** Per-category budget analysis; PocketSmith precomputes over/under for us. */
export async function budgetByCategory(opts: { startDate: string; endDate: string }): Promise<PsCategoryBudget[]> {
  const raw = await api<any[]>(`/users/${await userId()}/budget`, {
    roll_up: 'true',
    start_date: opts.startDate,
    end_date: opts.endDate,
  })
  // The transfer marking lives on the category object here, not the entry.
  return (Array.isArray(raw) ? raw : [])
    .filter((e) => e?.expense && !e?.is_transfer && !e?.category?.is_transfer)
    .map((e) => {
      const forecast = Math.abs(e.expense.total_forecast_amount ?? 0)
      return {
        title: e.category?.title ?? 'Uncategorised',
        actual: Math.abs(e.expense.total_actual_amount ?? 0),
        forecast,
        overBy: e.expense.total_over_by ?? 0,
        underBy: e.expense.total_under_by ?? 0,
        from: e.expense.start_date ?? opts.startDate,
        to: e.expense.end_date ?? opts.endDate,
        // Absent only from a sparse reply; an allowance then means a budget.
        budgeted: typeof e.is_budgeted === 'boolean' ? e.is_budgeted : forecast !== 0,
      }
    })
}
