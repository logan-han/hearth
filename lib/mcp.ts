/**
 * Hearth's tools, offered over the Model Context Protocol.
 *
 * An MCP client is the only way in besides the dashboard, and it gets every
 * tool at once: a capable client picks well from a long list. Every call runs
 * as the member whose key it carries: their calendar, their name on what it
 * writes.
 *
 * Nothing here imports the MCP SDK. The transport lives in the route; this
 * file only turns a tool name and some input into an answer, so it can be
 * tested without standing a server up.
 */
import { z } from 'zod'
import { buildTools, allToolNames } from './tools'
import type { ToolContext } from './tools/context'
import {
  listMemories, openQuestions, connectionsFor, allMembersWithLinks, pendingProposals, goalsIn, listRoutines, allLists,
} from './db/queries'
import { goalSummary } from './tools/goals'
import { spanLabel } from './tools/familycal'
import { hydrateSecrets } from './settings'
import { formatLocal } from './cron'
import { timezone, appUrl } from './env'
import { describeError } from './errors'
import type { Member } from './db/schema'

export const SERVER_INFO = { name: 'hearth', version: '3.1.0' }

/** The name of the tool that carries what a client needs before its first call. */
export const CONTEXT_TOOL = 'hearth_context'

/** What the client is told about this server before it calls anything. */
export const INSTRUCTIONS = [
  "Hearth is one household's assistant: a shared family calendar, shared lists, the facts the",
  "household keeps, each member's own calendar, the money feed, Notion and the family board.",
  'You are calling as one member of that family, and every change is made in their name.',
  '',
  `Call ${CONTEXT_TOOL} first. It says who you are acting as, the household clock, the family and`,
  'their linked accounts, the shared lists, the facts on file, and whatever is still open, with the',
  'ids the other tools take. morning_brief and money_snapshot gather the day and the money in one',
  'call each.',
  '',
  "The lists and the facts are the family's shared memory: every member's assistant reads and changes",
  'the same ones. Keep household facts and list items here, not in your own memory or notes, where the',
  'rest of the family would never see them: remember files a fact, replaces corrects one, forget retires',
  "one, and the list tools change a list. Other members' assistants change them between your calls, so",
  'read a list or recall a fact again rather than going by an earlier read; where your own memory of',
  'the household disagrees with Hearth, go by Hearth.',
  '',
  'Nothing is posted anywhere: what you are told is for you to pass on. Nothing is added behind',
  "the household's back either: propose_family_event puts an event to the family rather than",
  'adding it.',
].join('\n')

/** The one line that adds a key to Claude Code. */
export function connectLine(key: string): string {
  return `claude mcp add --transport http hearth ${appUrl()}/api/mcp --header "Authorization: Bearer ${key}"`
}

/** A tool as an MCP client sees it, before anyone has said who is calling. */
export type Descriptor = { name: string; description: string; inputSchema: z.ZodType }

/**
 * Descriptions and schemas are the same whoever asks, so they can be read off
 * a context-free build; only the call itself needs to know who is calling.
 */
const BLANK: ToolContext = { member: null, memberName: '', now: new Date(0) }

type Executable = {
  description?: string
  inputSchema: z.ZodType
  execute?: (input: never, options: never) => Promise<unknown>
}

const registry = (ctx: ToolContext) => buildTools(ctx) as unknown as Record<string, Executable>

export function descriptors(): Descriptor[] {
  const built = registry(BLANK)
  return [
    {
      name: CONTEXT_TOOL,
      description:
        'Who you are acting as, the household clock, the family and their linked accounts, the shared lists, the facts on file, ' +
        'the event proposals awaiting a yes, the questions still open, your goals and the routines. ' +
        'Read it before your first call; the ids the other tools take come from here.',
      inputSchema: z.object({}),
    },
    ...allToolNames().map((name) => ({
      name,
      description: built[name].description ?? '',
      inputSchema: built[name].inputSchema,
    })),
  ]
}

/** The member a call runs as, and which of their keys it came with: each key keeps its own "what's new" markers. */
export type Caller = { member: Member; keyId: number }

export type McpResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

const answer = (text: string, isError = false): McpResult => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
})

/** Run one tool as this member. Every failure comes back as a result, never as a throw. */
export async function callTool(name: string, input: unknown, caller: Caller): Promise<McpResult> {
  const { member } = caller
  try {
    // The keys the tools reach for are stored, not deployed, so they have to be
    // in the environment before the first one runs.
    await hydrateSecrets()
    if (name === CONTEXT_TOOL) return answer(await context(member))

    const ctx: ToolContext = { member, memberName: member.name, now: new Date(), via: 'mcp' }
    const entry = registry(ctx)[name]
    if (!entry?.execute) return answer(`Hearth has no tool called ${name}.`, true)
    const result = await entry.execute(input as never, { toolCallId: `mcp-${name}`, messages: [] } as never)
    return answer(render(result))
  } catch (err) {
    return answer(describeError(err), true)
  }
}

/** Facts are cheap to keep and costly to read; the context carries the newest few dozen, recall the rest. */
const FACTS_IN_CONTEXT = 50

/**
 * Everything a client needs before its first call: who it acts as, the
 * household clock, the family and their linked accounts, what is waiting on
 * a yes, the open questions, the member's own goals, the routines, the shared
 * lists and the facts on file. Another member's goals are never in it.
 */
export async function context(member: Member, now: Date = new Date()): Promise<string> {
  const [memories, lists, questions, members, connections, proposals, goals, routines] = await Promise.all([
    listMemories(FACTS_IN_CONTEXT).catch(() => []),
    allLists().catch(() => []),
    openQuestions().catch(() => []),
    allMembersWithLinks().catch(() => []),
    connectionsFor(member.id).catch(() => []),
    pendingProposals(now).catch(() => []),
    goalsIn({ memberId: member.id })
      .then((rows) => Promise.all(rows.map((g) => goalSummary(g, now))))
      .catch(() => []),
    listRoutines().catch(() => []),
  ])

  const lines = [
    `You are acting as ${member.name}${member.isAdmin ? ', an admin of this household' : ''}.`,
    `NOW: ${formatLocal(now)} (${timezone()}).`,
    // Said here as well as in the instructions, which not every client hands
    // to its model: every client is told to read this first.
    "The lists and facts are the family's shared memory, read and changed by every member's assistant: " +
      'file household facts and list changes here rather than in your own memory, and read them again rather than ' +
      'going by an earlier read, as others change them between your calls.',
  ]
  const family = members.filter((m) => m.allowed)
  if (family.length) {
    // Every member's links, not just the caller's: without this a client
    // invents claims like "her account isn't linked" about accounts that are.
    lines.push(
      'Family members and their linked accounts: ' +
        family
          .map((m) => `${m.name}${m.linked.length ? ` (${m.linked.map((l) => `${l.provider}: ${l.email ?? 'linked'}${l.readOnly ? ', read only' : ''}`).join(', ')})` : ' (nothing linked)'}`)
          .join('; ') +
        '. Personal calendars are read as the caller alone; nobody else\'s is ever opened.',
    )
  }
  if (connections.length === 0) {
    lines.push(`${member.name} has no linked calendar yet; they can link one at ${appUrl()}/connect.`)
  }
  if (proposals.length) {
    lines.push('Event proposals awaiting a yes from anyone in the family (accept_event_proposal or reject_event_proposal with the id):')
    lines.push(...proposals.map((p) => `- proposal_id ${p.id}: "${p.title}" at ${spanLabel(p.startsAt, p.endsAt, p.allDay)}`))
  }
  if (questions.length) {
    lines.push('Questions put to the family, still open (answer_question with the id: the fact in their words for a yes or a correction, nothing for a no):')
    lines.push(...questions.map((qn) => `- question_id ${qn.id}: ${qn.question} (would keep: "${qn.candidate}")`))
  }
  if (goals.length) {
    lines.push('Your goals in progress (goal_status for the detail; update_goal to tick steps off or add them, log progress, move the target or close one):')
    lines.push(
      ...goals.map(
        (g) =>
          `- goal_id ${g.goal_id}: "${g.title}", ${g.steps_done} of ${g.steps_total} steps done` +
          (g.target_date ? `, target ${g.target_date} (${g.days_left} days)` : '') +
          (g.next_step ? `, next: ${g.next_step}` : ''),
      ),
    )
  }
  if (routines.length) {
    lines.push(`Routines kept (run_routine by name when one is asked for, then carry out its steps): ${routines.map((r) => r.name).join('; ')}.`)
  }
  if (lists.length) {
    lines.push(`Shared lists (show_list for what is on one): ${lists.map((l) => `${l.name} (${l.open} open)`).join('; ')}.`)
  }
  if (memories.length) {
    lines.push('Known household facts:')
    lines.push(...memories.map((m) => `- [${m.id}] ${m.content}`))
  }
  return lines.join('\n')
}

const render = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2)
