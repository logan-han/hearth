import { tool } from 'ai'
import { z } from 'zod'
import * as ps from '../providers/pocketsmith'
import type { PsCategory, PsCategoryBudget, PsTransaction, PsTransactionAccount, PsTransactionChange } from '../providers/pocketsmith'
import { localDateKey } from '../cron'
import { findRecurring, daysBetween, MONTH_OF_CHANGES } from '../recurring'
import { timezone } from '../env'
import { writeFailure, type ToolContext } from './context'
import { describeError } from '../errors'

const money = (n: number, currency = 'AUD') =>
  new Intl.NumberFormat('en-AU', { style: 'currency', currency }).format(n)

const DATE = z.string().describe(`Date as YYYY-MM-DD, in ${timezone()}`)

/** A date a write sends, held to YYYY-MM-DD so PocketSmith is never left to read another form as a date. */
const WRITE_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD').describe(`Date as YYYY-MM-DD, in ${timezone()}`)

const NOT_CONFIGURED = 'PocketSmith is not configured.'

/** How a category is named to the tools that take one. */
const NAMED_CATEGORY = 'A category as PocketSmith names it, e.g. "Groceries", or with the ones above it, "Food > Groceries"; list_categories lists them'

/** One transaction as the tools hand it over, with the id the tools that change it take. */
const transactionView = (t: PsTransaction) => ({
  id: t.id,
  date: t.date,
  payee: t.payee,
  amount: money(t.amount),
  category: t.category ?? 'Uncategorised',
  account: t.account,
  ...(t.note ? { note: t.note } : {}),
  ...(t.memo ? { memo: t.memo } : {}),
  ...(t.labels.length ? { labels: t.labels } : {}),
  ...(t.isTransfer || t.categoryIsTransfer ? { transfer: true } : {}),
  ...(t.needsReview ? { needs_review: true } : {}),
})

/** A name as it is matched: case, runs of spaces and the spaces around ">" aside. */
const nameKey = (s: string) => s.toLowerCase().replace(/\s*>\s*/g, '>').replace(/\s+/g, ' ').trim()

/**
 * The category a name means: its whole path ("Food > Groceries") or its own
 * title. A title two categories share is refused until it is named with the
 * ones above it, and a name that matches none is never stretched to the
 * nearest: a transaction filed under the wrong category reads as right ever after.
 */
export function findCategory(categories: PsCategory[], name: string): { category: PsCategory } | { error: string } {
  const wanted = nameKey(name)
  if (!wanted) return { error: 'Name a category.' }
  const byPath = categories.filter((c) => nameKey(c.path) === wanted)
  const matches = byPath.length ? byPath : categories.filter((c) => nameKey(c.title) === wanted)
  if (matches.length === 1) return { category: matches[0] }
  if (matches.length > 1) {
    return { error: `More than one PocketSmith category is called "${name.trim()}": ${matches.map((c) => c.path).join('; ')}. Name it with the ones above it, as written here.` }
  }
  const near = categories.filter((c) => nameKey(c.path).includes(wanted))
  return {
    error: `No PocketSmith category is called "${name.trim()}". ${near.length ? `Nearest: ${near.map((c) => c.path).join('; ')}` : `Its categories: ${categories.map((c) => c.path).join('; ') || 'none'}`}.`,
  }
}

/** The transaction account a name means: the one it names in full, or else the only one whose name holds it. */
export function findAccount(accounts: PsTransactionAccount[], name: string): { account: PsTransactionAccount } | { error: string } {
  const wanted = nameKey(name)
  const whole = accounts.filter((a) => nameKey(a.name) === wanted)
  const matches = whole.length ? whole : wanted ? accounts.filter((a) => nameKey(a.name).includes(wanted)) : []
  if (matches.length === 1) return { account: matches[0] }
  if (matches.length > 1) return { error: `"${name.trim()}" could be any of these PocketSmith accounts: ${matches.map((a) => a.name).join('; ')}. Give the whole name.` }
  return { error: `No PocketSmith account is called "${name.trim()}". Its accounts: ${accounts.map((a) => a.name).join('; ') || 'none'}.` }
}

/** PocketSmith keeps a transaction's labels as one line with a comma between each, so a label can hold no comma, and a blank one is none. */
function labelProblem(labels: string[]): string | null {
  if (labels.some((l) => !l.trim())) return 'A label cannot be blank.'
  const comma = labels.find((l) => l.includes(','))
  return comma ? `PocketSmith keeps labels apart with commas, so "${comma}" cannot be one: give each label on its own.` : null
}

/** The labels after some are taken off and some put on, case aside; a label already there keeps its own spelling. */
function relabel(current: string[], add: string[], remove: string[]): string[] {
  const off = new Set(remove.map((l) => l.trim().toLowerCase()))
  const out = current.filter((l) => !off.has(l.toLowerCase()))
  for (const label of add.map((l) => l.trim())) {
    if (!out.some((l) => l.toLowerCase() === label.toLowerCase())) out.push(label)
  }
  return out
}

/** Whole cents, so a sum that floating point spells $12.3499999 is the $12.35 it means. */
const cents = (n: number) => Math.round(n * 100)

/** What a new category rule files, in words, by how far back it reaches. */
const RULE_FILES: Record<ps.RuleReach, string> = {
  uncategorised: 'every match from now on, and those already there with no category',
  all: 'every match from now on, and every one already there, whatever it was filed under',
  new_only: 'every match from now on',
}

/**
 * Beside a transaction left counted as a transfer by its category, whatever its
 * own marking: PocketSmith takes a transfer category as a transfer either way.
 */
const stillATransfer = (t: PsTransaction) =>
  `Its category, ${t.category}, is a transfer category, so summaries still leave it out: file it under another category for it to count.`

type BudgetLine = Pick<PsCategoryBudget, 'budgeted' | 'forecast' | 'overBy' | 'underBy'>

/** The three budget states that must never be confused, worded exactly. */
export const NO_BUDGET = 'no budget set'
export const NOTHING_LEFT = 'nothing left after rollover'

/**
 * Where a category stands, in PocketSmith's own reckoning. Its allowance for
 * a month is the budget after rollover, so a category overspent earlier in
 * the year can be allowed $0 this month while still being budgeted: that is
 * "nothing left after rollover", never "no budget set", and never an
 * overspend on its own, however PocketSmith counts its over-by against a
 * zero. "Over by $X" is for an allowance above $0 that was spent past. Only
 * a category with no budget at all is "no budget set".
 */
export function budgetPosition(c: BudgetLine, currency: string): string {
  if (!c.budgeted) return NO_BUDGET
  if (c.forecast === 0) return NOTHING_LEFT
  if (c.overBy > 0) return `over by ${money(c.overBy, currency)}`
  if (c.underBy > 0) return `under by ${money(c.underBy, currency)}`
  return 'on budget'
}

/** Over budget in the only sense that counts: an allowance above $0, spent past. */
export const overBudget = (c: BudgetLine) => c.budgeted && c.forecast > 0 && c.overBy > 0

/** First and last day of the month containing `now`, as local date keys. */
function currentMonth(now: Date): { start: string; end: string } {
  const key = localDateKey(now)
  const [y, m] = key.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate()
  return { start: `${key.slice(0, 7)}-01`, end: `${key.slice(0, 7)}-${String(lastDay).padStart(2, '0')}` }
}

/**
 * Beside a summary whose read stopped at the provider's bound: the range
 * can hold more than was summed, and a total given as the whole would be short.
 */
const readShort = (read: number) =>
  `the read stopped at the most one summary takes (${read} transactions), so the range may hold more than these figures count; a shorter range counts them all`

/**
 * Everything a search looks in. "The ones marked with a name" means what the
 * household wrote on them, in a note or a label, which a summary showed only
 * for its six largest; and PocketSmith's own search skips the memo, so the
 * match is made here, on every field, ignoring case.
 */
const searchable = (t: PsTransaction) =>
  [t.payee, t.originalPayee, t.note, t.memo, ...t.labels, t.category, t.account].filter(Boolean).join('\n').toLowerCase()

/** The same day `months` earlier, as YYYY-MM-DD; the 31st of a shorter month runs into the next, which a look-back can bear. */
function monthsBack(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1 - months, d)).toISOString().slice(0, 10)
}


export function moneyTools(ctx: ToolContext) {
  return {
    recurring_payments: tool({
      description:
        'Subscriptions and regular bills found in the PocketSmith feed: each payee paid on a steady rhythm, how often, what it usually costs and comes to a month, when the next is due, ' +
        'whether its price changed at the last payment, whether it is new, and whether the next is overdue (cancelled, moved or late). ' +
        'Use it for "what subscriptions do we have", "what do we pay every month", "did that go up", "anything we could cut". Found in code, not guessed: quote it as given.',
      inputSchema: z.object({
        months: z.number().int().min(3).max(18).default(12).describe('How far back to look'),
        search: z.string().optional().describe('Only payees containing this'),
      }),
      execute: async ({ months, search }) => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        const end = localDateKey(ctx.now)
        const start = monthsBack(end, months ?? 12)
        try {
          const txns = await ps.listTransactions({ startDate: start, endDate: end, limit: ps.MAX_TRANSACTIONS })
          // Money out, not moved between the household's own accounts.
          const paid = txns
            .filter((t) => t.amount < 0 && !t.isTransfer && !t.categoryIsTransfer)
            .map((t) => ({ date: t.date, payee: t.payee, amount: -t.amount }))
          const needle = search?.trim().toLowerCase()
          const found = findRecurring(paid, end).filter((r) => !needle || r.payee.toLowerCase().includes(needle))
          const live = found.filter((r) => !r.overdue)
          return {
            from: start,
            to: end,
            ...(txns.length >= ps.MAX_TRANSACTIONS ? { incomplete: readShort(txns.length) } : {}),
            monthly_total: money(live.reduce((sum, r) => sum + r.monthly, 0)),
            recurring: found.map((r) => ({
              payee: r.payee,
              how_often: r.cadence,
              usually: money(r.typical),
              a_month: money(r.monthly),
              last_paid_on: r.last,
              last_amount: money(r.lastAmount),
              next_due: r.next,
              payments_seen: r.count,
              ...(r.previousAmount !== undefined ? { price_change: `${money(r.previousAmount)} to ${money(r.lastAmount)} at the last payment` } : {}),
              // New in the month it was first seen often enough to count, whatever its rhythm.
              ...(r.fresh && daysBetween(r.last, end) <= MONTH_OF_CHANGES ? { new: `first paid ${r.first}` } : {}),
              ...(r.overdue
                ? { overdue: `due by ${r.next} and not seen since; it may have been cancelled, moved, or be late`, overdue_since: r.overdueSince }
                : {}),
            })),
            note: 'monthly_total adds up the ones not overdue, each at what it usually costs, worked out in code: quote it as given.',
          }
        } catch (e) {
          return { error: describeError(e) }
        }
      },
    }),

    list_bank_accounts: tool({
      description: 'Show the household bank accounts connected to PocketSmith and their balances.',
      inputSchema: z.object({}),
      execute: async () => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        try {
          return {
            accounts: (await ps.listAccounts()).map((a) => ({
              name: a.name, type: a.type,
              balance: a.balance === null ? null : money(a.balance, a.currency.toUpperCase()),
              as_at: a.balanceDate,
            })),
          }
        } catch (e) {
          return { error: describeError(e) }
        }
      },
    }),

    list_transactions: tool({
      description:
        'List PocketSmith transactions one by one, across every account connected there: payee, amount, date, category, account, and the note, memo and labels written on each, with the id update_transaction takes. ' +
        'Use this for "what did we buy on the 16th", "show the ones with <name> in the note", "did that charge go through", "what still needs a category". ' +
        'search keeps only those whose payee, note, memo, labels, category or account contain it. total_in, total_out and net sum every match, transfers included, so what a set of transactions comes to is read from them, not added up.',
      inputSchema: z.object({
        from: DATE.optional().describe('Defaults to the first of this month'),
        to: DATE.optional().describe('Defaults to today'),
        search: z.string().optional().describe('A word or name to look for, such as one written in the notes; case is ignored'),
        account: z.string().optional().describe('Only the accounts whose name contains this'),
        only: z
          .enum(['uncategorised', 'needs_review'])
          .optional()
          .describe('Only those with no category, or only those PocketSmith marks as still to review'),
        limit: z.number().int().min(1).max(100).default(50).describe('How many to list; the totals count every match'),
      }),
      execute: async ({ from, to, search, account, only, limit }) => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        // A range given only its end starts that month, not this one, which may come after it.
        const start = from ?? (to ? `${to.slice(0, 7)}-01` : currentMonth(ctx.now).start)
        const end = to ?? localDateKey(ctx.now)
        try {
          const txns = await ps.listTransactions({ startDate: start, endDate: end, limit: ps.MAX_TRANSACTIONS })
          const where = account?.trim().toLowerCase()
          const inAccount = where ? txns.filter((t) => (t.account ?? '').toLowerCase().includes(where)) : txns
          if (where && inAccount.length === 0) {
            const names = [...new Set(txns.map((t) => t.account).filter(Boolean))]
            return { error: `No transactions from ${start} to ${end} in an account matching "${account}". Accounts with transactions then: ${names.join(', ') || 'none'}.` }
          }
          const needle = search?.trim().toLowerCase()
          const kept = inAccount.filter(
            (t) =>
              (!needle || searchable(t).includes(needle)) &&
              (only !== 'uncategorised' || t.category === null) &&
              (only !== 'needs_review' || t.needsReview),
          )
          const matched = kept.sort((a, b) => b.date.localeCompare(a.date))
          const totalIn = matched.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0)
          const totalOut = matched.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0)
          const shown = matched.slice(0, limit)
          return {
            from: start, to: end,
            ...(search ? { search } : {}),
            ...(account ? { account } : {}),
            ...(only ? { only } : {}),
            matched: matched.length,
            ...(txns.length >= ps.MAX_TRANSACTIONS ? { incomplete: readShort(txns.length) } : {}),
            total_in: money(totalIn), total_out: money(totalOut), net: money(totalIn - totalOut),
            ...(shown.length < matched.length ? { more_not_shown: matched.length - shown.length } : {}),
            transactions: shown.map(transactionView),
          }
        } catch (e) {
          return { error: describeError(e) }
        }
      },
    }),

    spending_summary: tool({
      description:
        'Total money in and out over a period, broken down by category, from PocketSmith. Defaults to the current month. Use this for "how much have we spent this month"; for the transactions themselves, list_transactions. ' +
        'Spend is what left the expense categories, net of refunds. A debit filed under an income category (a tax payment, a levy) is a deduction from income, not spend: it is reported under deductions and never in the category breakdown.',
      inputSchema: z.object({
        from: DATE.optional().describe('Defaults to the first of this month'),
        to: DATE.optional().describe('Defaults to the last day of this month'),
      }),
      execute: async ({ from, to }) => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        const month = currentMonth(ctx.now)
        const start = from ?? month.start
        const end = to ?? month.end

        try {
          const txns = await ps.listTransactions({ startDate: start, endDate: end, limit: ps.MAX_TRANSACTIONS })
          // Transfers move money between our own accounts (or square up a
          // reimbursement); counting them would double the total and make
          // every summary wrong. PocketSmith marks them two ways: a flag on
          // the transaction, or the whole category being a transfer bucket.
          const real = txns.filter((t) => !t.isTransfer && !t.categoryIsTransfer)
          // Each side of the ledger is the category's, as PocketSmith keeps
          // it, not the sign's: a tax payment filed under income is a
          // deduction from income, a rebate filed under an expense comes off
          // the spend. Only an uncategorised transaction goes by its sign.
          // That is how PocketSmith's own totals are reckoned, so the figures
          // here agree with the budget's.
          const sideOf = (t: PsTransaction) => t.categoryKind ?? (t.amount < 0 ? 'expense' : 'income')
          const expenses = real.filter((t) => sideOf(t) === 'expense')
          const incomeSide = real.filter((t) => sideOf(t) === 'income')
          const byCategory = new Map<string, number>()
          for (const t of expenses) {
            const key = t.category ?? 'Uncategorised'
            byCategory.set(key, (byCategory.get(key) ?? 0) - t.amount)
          }
          const total = expenses.reduce((s, t) => s - t.amount, 0)
          const received = incomeSide.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0)
          const deductions = incomeSide.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0)
          const isDeduction = (t: PsTransaction) => t.amount < 0 && sideOf(t) === 'income'

          return {
            source: 'pocketsmith', from: start, to: end, transactions: real.length,
            ...(txns.length >= ps.MAX_TRANSACTIONS ? { incomplete: readShort(txns.length) } : {}),
            spent: money(total), received: money(received),
            ...(deductions > 0 ? { deductions: money(deductions), net_income: money(received - deductions) } : {}),
            net: money(received - deductions - total),
            by_category: [...byCategory]
              .filter(([, amount]) => amount > 0)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 12)
              .map(([category, amount]) => ({
                category, amount: money(amount), share_of_spend: `${Math.round((amount / total) * 100)}%`,
              })),
            // The payee is what turns "$1,198 Medical" into "the AHM premium".
            // A deduction is still a payment the household made, so it is
            // listed among the largest, and says what it counts as.
            largest: real
              .filter((t) => t.amount < 0)
              .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))
              .slice(0, 6)
              .map((t) => ({
                payee: t.payee,
                amount: money(Math.abs(t.amount)),
                category: t.category ?? 'Uncategorised',
                date: t.date,
                note: t.note ?? t.memo,
                ...(isDeduction(t) ? { counts_as: 'a deduction from income, not spend' } : {}),
              })),
            // Salary credits are the income source, not news; this list exists
            // so a genuinely unusual credit (a refund, a payout) is visible. A
            // credit filed under an expense came off that spend above, and
            // says so: without the word, a report that called one a refund was
            // cut as saying what the evidence did not.
            largest_credits: real
              .filter((t) => t.amount > 0)
              .sort((a, b) => b.amount - a.amount)
              .slice(0, 3)
              .map((t) => ({
                payee: t.payee,
                amount: money(t.amount),
                category: t.category ?? 'Uncategorised',
                date: t.date,
                note: t.note ?? t.memo,
                ...(sideOf(t) === 'expense' ? { counts_as: 'a refund, taken off the spend in its category' } : {}),
              })),
          }
        } catch (e) {
          return { error: describeError(e) }
        }
      },
    }),

    budget_summary: tool({
      description:
        'PocketSmith budget for a month: what was forecast against what actually happened.',
      inputSchema: z.object({ from: DATE.optional(), to: DATE.optional() }),
      execute: async ({ from, to }) => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        const month = currentMonth(ctx.now)
        try {
          const [s, perCategory] = await Promise.all([
            ps.budgetSummary({ startDate: from ?? month.start, endDate: to ?? month.end }),
            ps.budgetByCategory({ startDate: from ?? month.start, endDate: to ?? month.end }),
          ])
          const cur = s.expense.currency.toUpperCase()

          // Pacing, precomputed so a caller quotes it: how much of the
          // budget is used, and (within one month) how far through it we are.
          const usedPct =
            s.expense.totalForecast !== 0
              ? `${Math.round((Math.abs(s.expense.totalActual) / Math.abs(s.expense.totalForecast)) * 100)}%`
              : null
          const startDate = from ?? month.start
          const endDate = to ?? month.end
          let monthProgress: string | null = null
          if (startDate.slice(0, 7) === endDate.slice(0, 7)) {
            const [y, m] = startDate.split('-').map(Number)
            const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate()
            // Elapsed is measured from today, clamped into the range, so asking
            // about the whole current month reads "24 of 31 days", not 31.
            const today = localDateKey(ctx.now)
            const endDay = Number(endDate.slice(8))
            const elapsed =
              today < startDate ? 0 : Math.min(today > endDate ? endDay : Number(today.slice(8)), endDay) - Number(startDate.slice(8)) + 1
            monthProgress = `${elapsed} of ${daysInMonth} days (${Math.round((elapsed / daysInMonth) * 100)}% of the month)`
          }

          // The budgeted categories come first, most over budget at the top
          // (a $0 allowance is never over it); spending with no budget behind
          // it is listed after them.
          const overAmount = (c: PsCategoryBudget) => (overBudget(c) ? c.overBy : 0)
          const listed = perCategory
            .filter((c) => c.forecast !== 0 || c.actual !== 0)
            .sort((a, b) => Number(b.budgeted) - Number(a.budgeted) || overAmount(b) - overAmount(a))
            .slice(0, 12)
          // Each state named together, worked out here so nothing downstream
          // has to tell a rollover-exhausted category from an unbudgeted one.
          const over = listed.filter(overBudget)
          const nothingLeft = listed.filter((c) => budgetPosition(c, cur) === NOTHING_LEFT).map((c) => c.title)
          const noBudget = listed.filter((c) => !c.budgeted && c.actual !== 0).map((c) => c.title)

          return {
            from: startDate,
            to: endDate,
            ...(monthProgress ? { period_progress: monthProgress } : {}),
            income: { actual: money(s.income.totalActual, cur), forecast: money(s.income.totalForecast, cur) },
            expenses: {
              actual: money(s.expense.totalActual, cur),
              forecast: money(s.expense.totalForecast, cur),
              ...(usedPct ? { used: usedPct } : {}),
            },
            // PocketSmith precomputes over/under per category; quote these
            // positions verbatim rather than doing arithmetic in prose.
            budget_by_category: listed.map((c) => ({
              category: c.title,
              actual: money(c.actual, cur),
              forecast: money(c.forecast, cur),
              budget_period: `${c.from} to ${c.to}`,
              position: budgetPosition(c, cur),
            })),
            ...(over.length ? { over_budget: over.map((c) => ({ category: c.title, position: budgetPosition(c, cur) })) } : {}),
            ...(nothingLeft.length ? { nothing_left_after_rollover: nothingLeft } : {}),
            ...(noBudget.length ? { no_budget_set: noBudget } : {}),
          }
        } catch (e) {
          return { error: describeError(e) }
        }
      },
    }),

    list_categories: tool({
      description:
        'The categories PocketSmith files transactions under, each named the way update_transaction, add_transaction and add_category_rule take it, ' +
        'with whether it holds income or spending, and whether it is a transfer category, which summaries leave out.',
      inputSchema: z.object({}),
      execute: async () => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        try {
          return {
            categories: (await ps.listCategories()).map((c) => ({
              category: c.path,
              ...(c.kind ? { kind: c.kind } : {}),
              ...(c.isTransfer ? { transfer: true } : {}),
            })),
          }
        } catch (e) {
          return { error: describeError(e) }
        }
      },
    }),

    update_transaction: tool({
      description:
        'Change one PocketSmith transaction, by the id list_transactions gives it: file it under another category, write its note, put labels on or take them off, ' +
        'rename its payee, mark it a transfer or not, or mark it reviewed. Only what is given changes, and was says what each changed field held before. ' +
        'To file every transaction from one payee under a category, those to come as well, use add_category_rule.',
      inputSchema: z.object({
        id: z.number().int().describe('The transaction id from list_transactions'),
        category: z.string().nullable().optional().describe(`${NAMED_CATEGORY}. null leaves it uncategorised`),
        note: z.string().nullable().optional().describe('Its note, in place of any note already there; null clears it'),
        add_labels: z.array(z.string()).optional().describe('Labels to put on it, beside those it has'),
        remove_labels: z.array(z.string()).optional().describe('Labels to take off it'),
        payee: z.string().optional().describe('A new payee name'),
        transfer: z.boolean().optional().describe("True when it only moved money between the household's own accounts, so summaries leave it out"),
        needs_review: z.boolean().optional().describe('False marks it reviewed'),
      }),
      execute: async ({ id, category, note, add_labels, remove_labels, payee, transfer, needs_review }) => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        if ([category, note, add_labels, remove_labels, payee, transfer, needs_review].every((v) => v === undefined)) {
          return { error: 'Nothing to change: give a category, a note, labels to add or remove, a payee, transfer or needs_review.' }
        }
        const labelError = labelProblem([...(add_labels ?? []), ...(remove_labels ?? [])])
        if (labelError) return { error: labelError }
        if (payee !== undefined && !payee.trim()) return { error: 'A payee cannot be blank.' }
        try {
          const [current, categories] = await Promise.all([
            ps.getTransaction(id),
            typeof category === 'string' ? ps.listCategories() : Promise.resolve([] as PsCategory[]),
          ])
          // Each field is compared with what the transaction holds, so only a
          // real difference is sent, and was says what each one held.
          const change: PsTransactionChange = {}
          const was: Record<string, unknown> = {}
          if (category !== undefined) {
            const found = category === null ? null : findCategory(categories, category)
            if (found && 'error' in found) return { error: found.error }
            const categoryId = found ? found.category.id : null
            if (categoryId !== current.categoryId) {
              change.categoryId = categoryId
              was.category = current.category ?? 'Uncategorised'
            }
          }
          if (note !== undefined && (note ?? '') !== (current.note ?? '')) {
            change.note = note ?? ''
            was.note = current.note
          }
          if (add_labels || remove_labels) {
            const labels = relabel(current.labels, add_labels ?? [], remove_labels ?? [])
            if (labels.length !== current.labels.length || labels.some((l, i) => l !== current.labels[i])) {
              change.labels = labels
              was.labels = current.labels
            }
          }
          if (payee !== undefined && payee.trim() !== current.payee) {
            change.payee = payee.trim()
            was.payee = current.payee
          }
          if (transfer !== undefined && transfer !== current.isTransfer) {
            change.isTransfer = transfer
            was.transfer = current.isTransfer
          }
          if (needs_review !== undefined && needs_review !== current.needsReview) {
            change.needsReview = needs_review
            was.needs_review = current.needsReview
          }
          const changed = Object.keys(was)
          const after = changed.length ? await ps.updateTransaction(id, change) : current
          const transferNote = transfer === false && after.categoryIsTransfer ? { still_a_transfer: stillATransfer(after) } : {}
          if (!changed.length) {
            return { skipped: true, id, reason: 'It is already so, so nothing was changed.', transaction: transactionView(current), ...transferNote }
          }
          return { id, changed, was, transaction: transactionView(after), ...transferNote }
        } catch (e) {
          if (e instanceof ps.PocketSmithError && e.status === 404) {
            return { error: `PocketSmith has no transaction ${id}: take the id from list_transactions.` }
          }
          return { error: describeError(e) }
        }
      },
    }),

    add_transaction: tool({
      description:
        'Record a transaction no bank feed brings into PocketSmith, such as cash spent, in one of its accounts. ' +
        'An account with a bank feed brings in its own, so one added there as well is counted twice. ' +
        'One with the same payee, amount and date already in that account is taken to be this one, and nothing is added unless another says it is a second.',
      inputSchema: z.object({
        account: z.string().describe('The account to put it in, as its transactions name it in list_transactions'),
        payee: z.string().describe('Who was paid, or who paid'),
        amount: z.number().positive().describe('How much, as a positive number'),
        direction: z.enum(['spent', 'received']).default('spent'),
        date: WRITE_DATE.optional().describe('YYYY-MM-DD; defaults to today'),
        category: z.string().optional().describe(NAMED_CATEGORY),
        note: z.string().optional(),
        labels: z.array(z.string()).optional(),
        transfer: z.boolean().default(false).describe("True when it only moved money between the household's own accounts"),
        another: z
          .boolean()
          .default(false)
          .describe('True to add it although one with the same payee, amount and date is already there, as a second of its own'),
      }),
      execute: async ({ account, payee, amount, direction, date, category, note, labels, transfer, another }) => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        if (!payee.trim()) return { error: 'Say who was paid, or who paid: a payee cannot be blank.' }
        const labelError = labelProblem(labels ?? [])
        if (labelError) return { error: labelError }
        const day = date ?? localDateKey(ctx.now)
        const signed = ((direction === 'received' ? 1 : -1) * cents(amount)) / 100
        try {
          const [accounts, categories] = await Promise.all([
            ps.listTransactionAccounts(),
            category !== undefined ? ps.listCategories() : Promise.resolve([] as PsCategory[]),
          ])
          const where = findAccount(accounts, account)
          if ('error' in where) return { error: where.error }
          const filed = category === undefined ? null : findCategory(categories, category)
          if (filed && 'error' in filed) return { error: filed.error }
          if (!another) {
            const sameDay = await ps.listTransactions({ startDate: day, endDate: day, accountId: where.account.id, limit: ps.MAX_TRANSACTIONS })
            const same = sameDay.find((t) => cents(t.amount) === cents(signed) && nameKey(t.payee) === nameKey(payee))
            if (same) {
              return {
                skipped: true,
                id: same.id,
                reason: `${where.account.name} already has ${same.payee}, ${money(same.amount)}, on ${day}, so nothing was added. If this is a second one, add it with another: true.`,
                transaction: transactionView(same),
              }
            }
          }
          const made = await ps.createTransaction(where.account.id, {
            payee: payee.trim(),
            amount: signed,
            date: day,
            ...(filed ? { categoryId: filed.category.id } : {}),
            ...(note?.trim() ? { note: note.trim() } : {}),
            ...(labels?.length ? { labels: labels.map((l) => l.trim()) } : {}),
            ...(transfer ? { isTransfer: true } : {}),
          })
          return { id: made.id, account: where.account.name, transaction: transactionView(made) }
        } catch (e) {
          return writeFailure(e)
        }
      },
    }),

    add_category_rule: tool({
      description:
        'Have PocketSmith file every transaction whose payee matches some words under one category: those still to come and, unless told otherwise, those already there with no category. ' +
        'Use it for "always put Woolworths under Groceries". A rule is made here but changed or removed only in PocketSmith, so give the words and the category as asked.',
      inputSchema: z.object({
        payee_matches: z.string().describe('The words PocketSmith looks for in the payee, e.g. "Woolworths"'),
        category: z.string().describe(NAMED_CATEGORY),
        apply_to: z
          .enum(['uncategorised', 'all', 'new_only'])
          .default('uncategorised')
          .describe(
            'Which transactions already there it files as well: "uncategorised", those with no category; "all", every match, moving each from the category it is under now; "new_only", none of them',
          ),
      }),
      execute: async ({ payee_matches, category, apply_to }) => {
        if (!ps.pocketsmithConfigured()) return { error: NOT_CONFIGURED }
        const words = payee_matches.trim()
        if (!words) return { error: 'Give the words to look for in the payee.' }
        try {
          const [categories, rules] = await Promise.all([ps.listCategories(), ps.listCategoryRules()])
          const found = findCategory(categories, category)
          if ('error' in found) return { error: found.error }
          const target = found.category
          // A rule cannot be changed or removed through the API, so a second
          // one for the same words is never made beside it.
          const standing = rules.find((r) => nameKey(r.payeeMatches) === nameKey(words))
          if (standing?.categoryId === target.id) {
            return { skipped: true, rule_id: standing.id, reason: `PocketSmith already files payees matching "${standing.payeeMatches}" under ${target.path}, so no rule was added.` }
          }
          if (standing) {
            const theirs = categories.find((c) => c.id === standing.categoryId)?.path ?? standing.category ?? 'another category'
            return {
              error: `PocketSmith already files payees matching "${standing.payeeMatches}" under ${theirs}. A rule cannot be changed from here: change or remove that one in PocketSmith first.`,
            }
          }
          const rule = await ps.createCategoryRule({ categoryId: target.id, payeeMatches: words, reach: apply_to })
          return { rule_id: rule.id, payee_matches: words, category: target.path, files: RULE_FILES[apply_to] }
        } catch (e) {
          return writeFailure(e)
        }
      },
    }),
  }
}
