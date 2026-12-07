import { searchTools } from './search'
import { calendarTools } from './calendar'
import { familyCalendarTools } from './familycal'
import { proposalTools } from './proposals'
import { listTools } from './lists'
import { moneyTools } from './money'
import { notionTools } from './notion'
import { jiraTools } from './jira'
import { memoryTools } from './memory'
import { weatherTools } from './weather'
import { browseTools } from './browse'
import { activityTools } from './activity'
import { goalTools } from './goals'
import { routineTools } from './routines'
import { briefTools } from './brief'
import type { ToolContext } from './context'
import { noteActivity } from '../activity'

export function buildTools(ctx: ToolContext) {
  return instrument(ctx, {
    ...searchTools,
    ...calendarTools(ctx),
    ...familyCalendarTools(ctx),
    ...proposalTools(ctx),
    ...listTools(ctx),
    ...moneyTools(ctx),
    ...notionTools(ctx),
    ...jiraTools(ctx),
    ...memoryTools(ctx),
    ...weatherTools(ctx),
    ...browseTools(ctx),
    ...activityTools(ctx),
    ...goalTools(ctx),
    ...routineTools(ctx),
    ...briefTools(ctx),
  })
}

/**
 * A write tool's answer that says it changed nothing after all: a fact or a
 * question already on file, a proposal already standing or still to be
 * judged, an event already on the calendar, an accept waiting on a
 * confirmation. Nothing happened, so nothing goes on the record.
 */
function changedNothing(result: unknown): boolean {
  if (typeof result !== 'object' || result === null) return false
  const r = result as Record<string, unknown>
  return (
    r.skipped === true || r.not_proposed_yet === true || r.already_proposed === true || r.already_on_calendar === true ||
    r.stored === false || r.asked === false || r.status === 'needs_confirmation'
  )
}

/**
 * Wrap every write tool so a change that goes through is kept on the record
 * of the member it was done for, never anyone else's. A result with an
 * `error` changed nothing, and neither did one that says so (see
 * changedNothing): a proposal already standing, or an accept still waiting
 * on a confirmation.
 */
function instrument<T extends Record<string, { execute?: (...args: never[]) => unknown }>>(ctx: ToolContext, tools: T): T {
  const out: Record<string, unknown> = { ...tools }
  for (const [name, t] of Object.entries(tools)) {
    if (!t.execute || !WRITE_TOOLS.has(name as ToolName)) continue
    const execute = t.execute
    out[name] = {
      ...t,
      execute: async (...args: never[]) => {
        const result = await execute(...args)
        const failed = typeof result === 'object' && result !== null && 'error' in result
        if (!failed && !changedNothing(result)) {
          await noteActivity({ memberId: ctx.member?.id ?? null, via: ctx.via ?? 'mcp', tool: name, input: args[0], result })
        }
        return result
      },
    }
  }
  return out as T
}

export type { ToolContext }

export type ToolName = keyof ReturnType<typeof buildTools>

/** Every tool, by name, in the order an MCP client is handed them. */
export function allToolNames(): ToolName[] {
  return Object.keys(buildTools({ member: null, memberName: '', now: new Date(0) })) as ToolName[]
}

/**
 * Tools that change something: the calendar, a list, memory, the money feed,
 * the board, a goal, a routine. Each one that goes through is kept on its
 * member's record of what was changed.
 */
export const WRITE_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  'add_family_event', 'update_family_event', 'cancel_family_event',
  'propose_family_event', 'accept_event_proposal', 'reject_event_proposal',
  'add_to_list', 'check_off_list', 'remove_from_list', 'clear_list',
  'remember', 'forget', 'unsure', 'answer_question',
  'create_calendar_event',
  'update_transaction', 'add_transaction', 'add_category_rule',
  'notion_append_to_page', 'jira_create_issue', 'jira_update_issue', 'jira_move_issue', 'jira_comment',
  'create_goal', 'update_goal',
  'save_routine', 'delete_routine',
])
