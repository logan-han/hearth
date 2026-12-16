import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { ListItem } from '@/lib/db/schema'

let store: ListItem[] = []
let nextId = 1

const findOrCreateList = vi.fn(async (name: string) => ({ id: 1, name: name.trim().toLowerCase(), createdAt: new Date() }))
const findList = vi.fn(async (name: string) =>
  name.trim().toLowerCase() === 'shopping' ? { id: 1, name: 'shopping', createdAt: new Date() } : undefined,
)
const listContents = vi.fn(async () => [...store].sort((a, b) => Number(a.done) - Number(b.done) || a.id - b.id))
// The query layer's own tests hold it to the detail (wording, races); these
// stand in for it closely enough to show what each tool makes of its answers.
const addListItems = vi.fn(async (_id: number, contents: string[]) =>
  contents.map((raw) => {
    const content = raw.trim()
    const open = store.find((i) => !i.done && i.content.toLowerCase() === content.toLowerCase())
    if (open) return { ...open, fresh: false }
    const row = { id: nextId++, listId: 1, content, done: false, addedBy: null, createdAt: new Date() } as ListItem
    store.push(row)
    return { ...row, fresh: true }
  }),
)
const markListItems = vi.fn(async (_id: number, needles: string[], done: boolean) => {
  const changed: ListItem[] = []
  const already: ListItem[] = []
  const find = (rows: ListItem[], n: string) =>
    rows.find((i) => i.content.toLowerCase() === n) ?? rows.find((i) => i.content.toLowerCase().includes(n))
  for (const n of needles.map((s) => s.trim().toLowerCase())) {
    const m = find(store.filter((i) => i.done !== done && !changed.includes(i)), n)
    if (m) { m.done = done; changed.push(m); continue }
    const settled = find(store.filter((i) => i.done === done && !changed.includes(i)), n)
    if (settled && !already.includes(settled)) already.push(settled)
  }
  return { changed, already }
})
const clearList = vi.fn(async (_id: number, onlyDone: boolean) => {
  const gone = store.filter((i) => (onlyDone ? i.done : true))
  store = store.filter((i) => !gone.includes(i))
  return gone
})
const removeListItems = vi.fn(async (_id: number, ids: number[]) => {
  const gone = store.filter((i) => ids.includes(i.id))
  store = store.filter((i) => !gone.includes(i))
  return gone
})

vi.mock('@/lib/db/queries', () => ({
  findOrCreateList, findList, listContents, addListItems, markListItems, clearList, removeListItems,
  allLists: vi.fn(async () => [{ name: 'shopping', open: store.filter((i) => !i.done).length }]),
}))

const { listTools } = await import('@/lib/tools/lists')

const ctx = { member: null, memberName: 'Rowan', now: new Date() }
const tools = listTools(ctx as never)
const run = (name: keyof ReturnType<typeof listTools>, args: unknown) =>
  (tools[name].execute as unknown as (a: unknown, o: unknown) => Promise<Record<string, unknown>>)(args, {})

beforeEach(() => { store = []; nextId = 1; vi.clearAllMocks() })

describe('add_to_list', () => {
  it('defaults to the shopping list', async () => {
    await run('add_to_list', { items: ['milk'], list: 'shopping' })
    expect(findOrCreateList).toHaveBeenCalledWith('shopping')
  })

  it('adds several things at once and counts what is open', async () => {
    const r = await run('add_to_list', { items: ['milk', 'eggs', 'bread'], list: 'shopping' })
    expect(r.added).toEqual(['milk', 'eggs', 'bread'])
    expect(r.open_count).toBe(3)
  })

  it('trims whitespace', async () => {
    const r = await run('add_to_list', { items: ['  butter  '], list: 'shopping' })
    expect(r.added).toEqual(['butter'])
  })

  it('does not add what is still on the list, says so, and hands back the list as it stands', async () => {
    await run('add_to_list', { items: ['milk'], list: 'shopping' })
    const r = await run('add_to_list', { items: ['Milk', 'eggs'], list: 'shopping' })
    expect(r).toMatchObject({
      added: ['eggs'],
      already_on_list: ['milk'],
      open_count: 2,
      on_list: [{ id: 1, item: 'milk' }, { id: 2, item: 'eggs' }],
    })
    expect(r.skipped).toBeUndefined()
  })

  it('says it changed nothing when everything asked for was already there', async () => {
    await run('add_to_list', { items: ['milk'], list: 'shopping' })
    const r = await run('add_to_list', { items: ['milk'], list: 'shopping' })
    expect(r).toMatchObject({ added: [], already_on_list: ['milk'], skipped: true })
    expect(store).toHaveLength(1)
  })
})

describe('show_list', () => {
  it('hides ticked items by default and shows them on request', async () => {
    await run('add_to_list', { items: ['milk', 'eggs'], list: 'shopping' })
    await run('check_off_list', { items: ['milk'], list: 'shopping', undo: false })

    const open = await run('show_list', { list: 'shopping', include_done: false })
    expect((open.items as { item: string }[]).map((i) => i.item)).toEqual(['eggs'])

    const all = await run('show_list', { list: 'shopping', include_done: true })
    expect(all.items).toHaveLength(2)
  })

  it('says when it was read, so an older read can be told apart', async () => {
    await run('add_to_list', { items: ['milk'], list: 'shopping' })
    expect(String((await run('show_list', { list: 'shopping', include_done: false })).as_of)).toMatch(/\d{4}/)
  })

  it('says so when the list does not exist', async () => {
    const r = await run('show_list', { list: 'packing', include_done: false })
    expect(r.items).toEqual([])
    expect(String(r.note)).toContain('no "packing" list')
  })
})

describe('check_off_list', () => {
  beforeEach(async () => {
    await run('add_to_list', { items: ['2L milk', 'free range eggs'], list: 'shopping' })
  })

  it('matches on substring, so "milk" ticks off "2L milk"', async () => {
    const r = await run('check_off_list', { items: ['milk'], list: 'shopping', undo: false })
    expect(r.ticked_off).toEqual(['2L milk'])
    expect(r.open_count).toBe(1)
  })

  it('can un-tick', async () => {
    await run('check_off_list', { items: ['milk'], list: 'shopping', undo: false })
    const r = await run('check_off_list', { items: ['milk'], list: 'shopping', undo: true })
    expect(r.unticked).toEqual(['2L milk'])
    expect(r.open_count).toBe(2)
  })

  it('reports when nothing matched rather than silently succeeding, with the list as it stands', async () => {
    const r = await run('check_off_list', { items: ['caviar'], list: 'shopping', undo: false })
    expect(String(r.error)).toContain('matched')
    expect(r.on_list).toEqual([{ id: 1, item: '2L milk' }, { id: 2, item: 'free range eggs' }])
  })

  it('reports what someone else already ticked off, and that it changed nothing when that is all', async () => {
    await run('check_off_list', { items: ['milk'], list: 'shopping', undo: false })
    const both = await run('check_off_list', { items: ['milk', 'eggs'], list: 'shopping', undo: false })
    expect(both).toMatchObject({ ticked_off: ['free range eggs'], already_ticked_off: ['2L milk'], open_count: 0 })
    expect(both.skipped).toBeUndefined()
    const again = await run('check_off_list', { items: ['eggs'], list: 'shopping', undo: false })
    expect(again).toMatchObject({ ticked_off: [], already_ticked_off: ['free range eggs'], skipped: true })
  })

  it('reports what someone else already put back', async () => {
    const r = await run('check_off_list', { items: ['milk'], list: 'shopping', undo: true })
    expect(r).toMatchObject({ unticked: [], already_on_list: ['2L milk'], skipped: true })
  })

  it('does not tick the same item twice for two similar terms', async () => {
    const r = await run('check_off_list', { items: ['milk', '2L'], list: 'shopping', undo: false })
    expect(r.ticked_off).toEqual(['2L milk'])
  })

  it('says so for a list that does not exist', async () => {
    const r = await run('check_off_list', { items: ['milk'], list: 'chores', undo: false })
    expect(String(r.error)).toContain('no "chores" list')
  })
})

describe('clear_list', () => {
  it('clears only ticked items by default', async () => {
    await run('add_to_list', { items: ['milk', 'eggs'], list: 'shopping' })
    await run('check_off_list', { items: ['milk'], list: 'shopping', undo: false })
    const r = await run('clear_list', { list: 'shopping', everything: false })
    expect(r.cleared).toBe(1)
    expect(store.map((i) => i.content)).toEqual(['eggs'])
  })

  it('wipes everything when asked explicitly', async () => {
    await run('add_to_list', { items: ['milk', 'eggs'], list: 'shopping' })
    const r = await run('clear_list', { list: 'shopping', everything: true })
    expect(r.cleared).toBe(2)
    expect(store).toHaveLength(0)
  })

  it('says it changed nothing when nothing was ticked, as after someone else cleared it', async () => {
    await run('add_to_list', { items: ['milk'], list: 'shopping' })
    expect(await run('clear_list', { list: 'shopping', everything: false })).toEqual({ list: 'shopping', cleared: 0, skipped: true })
  })

  it('says so for a list that does not exist', async () => {
    const r = await run('clear_list', { list: 'chores', everything: false })
    expect(String(r.error)).toContain('no "chores" list')
  })
})

describe('remove_from_list', () => {
  it('deletes items by id, gone for good', async () => {
    await run('add_to_list', { items: ['milk', 'bread'], list: 'shopping' })
    const r = await run('remove_from_list', { ids: [1], list: 'shopping' })
    expect(r).toMatchObject({ list: 'shopping', removed: ['milk'], on_list: [{ id: 2, item: 'bread' }] })
    expect(store.map((i) => i.content)).toEqual(['bread'])
  })

  it('says which ids were no longer there, and refuses when none were, with the list as it stands', async () => {
    await run('add_to_list', { items: ['milk', 'bread'], list: 'shopping' })
    const some = await run('remove_from_list', { ids: [1, 7], list: 'shopping' })
    expect(some).toMatchObject({ removed: ['milk'], not_on_list: [7] })
    const none = await run('remove_from_list', { ids: [1], list: 'shopping' })
    expect(String(none.error)).toContain('since you read it')
    expect(none.on_list).toEqual([{ id: 2, item: 'bread' }])
  })

  it('says so for a list that does not exist', async () => {
    const r = await run('remove_from_list', { ids: [1], list: 'chores' })
    expect(String(r.error)).toContain('chores')
  })
})

describe('show_lists', () => {
  it('shows every list with its open count', async () => {
    await run('add_to_list', { items: ['milk'], list: 'shopping' })
    const r = await run('show_lists', {})
    expect(r.lists).toEqual([{ name: 'shopping', open: 1 }])
  })
})
