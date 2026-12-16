import { tool } from 'ai'
import { z } from 'zod'
import {
  findOrCreateList, findList, allLists, addListItems, listContents,
  markListItems, removeListItems, clearList,
} from '../db/queries'
import type { ListItem } from '../db/schema'
import { formatLocal } from '../cron'
import type { ToolContext } from './context'

const DEFAULT_LIST = 'shopping'

const listName = z
  .string()
  .default(DEFAULT_LIST)
  .describe('Which list, e.g. "shopping", "hardware", "packing". Defaults to the shopping list.')

function render(items: { id: number; content: string; done: boolean }[]) {
  return items.map((i) => ({ id: i.id, item: i.content, done: i.done }))
}

/**
 * What is still to get on a list, as it stands after a write. Every member's
 * assistant changes the same lists, so each write hands the list back and a
 * caller working from an earlier read catches up with what the others did.
 */
async function onList(listId: number) {
  const open = (await listContents(listId)).filter((i) => !i.done)
  return { open_count: open.length, on_list: open.map((i) => ({ id: i.id, item: i.content })) }
}

const contents = (rows: readonly ListItem[]) => rows.map((r) => r.content)

export function listTools(ctx: ToolContext) {
  return {
    add_to_list: tool({
      description:
        "Add one or more things to a shared family list, which every member's assistant reads and changes. Use this, rather than your own memory or notes, " +
        'for "add milk to the shopping list", "we need batteries", "put sunscreen on the packing list". ' +
        'Something already on the list and still to get is not added twice; the result says so, and shows the list as it now stands.',
      inputSchema: z.object({
        items: z.array(z.string()).min(1).describe('The things to add, one per entry'),
        list: listName,
      }),
      execute: async ({ items, list }) => {
        const target = await findOrCreateList(list)
        const rows = await addListItems(target.id, items, ctx.member?.id ?? null)
        const added = contents(rows.filter((r) => r.fresh))
        const already = contents(rows.filter((r) => !r.fresh))
        return {
          list: target.name,
          added,
          ...(already.length ? { already_on_list: already } : {}),
          ...(added.length ? {} : { skipped: true }),
          ...(await onList(target.id)),
        }
      },
    }),

    show_list: tool({
      description:
        "Show what is on a shared family list right now. Other members' assistants change the lists too, so read it again rather than going by an earlier read.",
      inputSchema: z.object({
        list: listName,
        include_done: z.boolean().default(false).describe('Include items already ticked off'),
      }),
      execute: async ({ list, include_done }) => {
        const target = await findList(list)
        if (!target) return { list, items: [], note: `There is no "${list}" list yet.` }
        const items = await listContents(target.id)
        return {
          list: target.name,
          as_of: formatLocal(ctx.now),
          items: render(include_done ? items : items.filter((i) => !i.done)),
        }
      },
    }),

    check_off_list: tool({
      description:
        'Tick items off a list once they are bought or done. Matches on substring, so "milk" ticks off "2L milk". ' +
        'Something another member has already ticked off is reported as such rather than ticked again.',
      inputSchema: z.object({
        items: z.array(z.string()).min(1),
        list: listName,
        undo: z.boolean().default(false).describe('Set true to un-tick instead'),
      }),
      execute: async ({ items, list, undo }) => {
        const target = await findList(list)
        if (!target) return { error: `There is no "${list}" list.` }
        const { changed, already } = await markListItems(target.id, items, !undo)
        if (changed.length === 0 && already.length === 0) {
          return { error: `Nothing on the ${target.name} list matched.`, ...(await onList(target.id)) }
        }
        return {
          list: target.name,
          [undo ? 'unticked' : 'ticked_off']: contents(changed),
          ...(already.length ? { [undo ? 'already_on_list' : 'already_ticked_off']: contents(already) } : {}),
          ...(changed.length ? {} : { skipped: true }),
          ...(await onList(target.id)),
        }
      },
    }),

    remove_from_list: tool({
      description:
        'Delete items from a list entirely, by their ids from show_list. An id no longer on the list, because someone else removed or cleared it, is reported as such.',
      inputSchema: z.object({ ids: z.array(z.number().int()).min(1), list: listName }),
      execute: async ({ ids, list }) => {
        const target = await findList(list)
        if (!target) return { error: `There is no "${list}" list.` }
        const gone = await removeListItems(target.id, ids)
        const missing = ids.filter((id) => !gone.some((g) => g.id === id))
        if (gone.length === 0) {
          return {
            error: `None of those are on the ${target.name} list now: someone may have removed or cleared them since you read it.`,
            ...(await onList(target.id)),
          }
        }
        return {
          list: target.name,
          removed: contents(gone),
          ...(missing.length ? { not_on_list: missing } : {}),
          ...(await onList(target.id)),
        }
      },
    }),

    clear_list: tool({
      description:
        'Empty a list. By default only removes the items already ticked off, which is the usual tidy-up after a shop.',
      inputSchema: z.object({
        list: listName,
        everything: z.boolean().default(false).describe('True wipes the whole list, not just ticked items'),
      }),
      execute: async ({ list, everything }) => {
        const target = await findList(list)
        if (!target) return { error: `There is no "${list}" list.` }
        const gone = await clearList(target.id, !everything)
        return { list: target.name, cleared: gone.length, ...(gone.length ? {} : { skipped: true }) }
      },
    }),

    show_lists: tool({
      description: 'Show which shared lists exist and how many open items each has.',
      inputSchema: z.object({}),
      execute: async () => ({ lists: await allLists() }),
    }),
  }
}
