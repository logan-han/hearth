import { tool } from 'ai'
import { z } from 'zod'
import { addMemory, replaceMemory, memoryFate, listMemories, deleteMemory, askQuestion, answerQuestion } from '../db/queries'
import { rankSimilar, findCorrected, DUPLICATE } from '../memory-match'
import { formatLocal } from '../cron'
import type { ToolContext } from './context'

/** Facts one recall hands back; past this the model is told to narrow it. */
const RECALL_LIMIT = 100

/**
 * What a caller holding an old fact id is told when that fact has moved on
 * since it was read: the fact standing in its place, or that it was forgotten.
 */
async function movedOn(id: number) {
  const fate = await memoryFate(id)
  if (!fate) return { error: `There is no fact ${id}.` }
  const was = { id, fact: fate.row.content }
  return fate.current
    ? {
        stored: false as const,
        changed_since_read: { was, now: { id: fate.current.id, fact: fate.current.content } },
        note:
          `Fact ${id} has been corrected since you read it. Check the fact as it now stands with the member; ` +
          `if theirs is newer still, call remember again with replaces: ${fate.current.id}.`,
      }
    : {
        stored: false as const,
        changed_since_read: { was, now: null },
        note: `Fact ${id} has been forgotten since you read it. Check with the member; to keep theirs anyway, call remember again without replaces.`,
      }
}

export function memoryTools(ctx: ToolContext) {
  return {
    remember: tool({
      description:
        "Store a durable household fact in the family's shared memory, which every member's assistant reads: routines, preferences, allergies, sizes, \"bin night is Monday\". " +
        "Use it, rather than your own memory, whenever someone asks you to remember something about the household or corrects a Known fact, so the rest of the family's assistants know it too. " +
        'A fact that is already Known is not stored again. When the new fact corrects an old one, pass the old id as replaces; ' +
        'if someone else has corrected or forgotten that fact since you read it, nothing is stored and you are shown it as it now stands. ' +
        'A correction that says a Known fact again but for a "not" or a number replaces it even without the id. ' +
        "Not for anything read in a notice, bill, booking or email: put that to the family with unsure instead.",
      inputSchema: z.object({
        fact: z.string().describe('One self-contained fact, written so it makes sense months later'),
        replaces: z.number().int().optional().describe('Id of the Known fact this one supersedes, if any'),
      }),
      execute: async ({ fact, replaces }) => {
        // Quality is cheapest to control at write time: a rewording of a fact
        // already on file is turned away here, before it can crowd the context.
        const existing = await listMemories(500)
        const similar = rankSimilar(fact, existing.filter((m) => m.id !== replaces))
        const top = similar[0]
        if (!replaces && top && top.score >= DUPLICATE) {
          return { stored: false, already_known: { id: top.row.id, fact: top.row.content } }
        }
        // A correction filed without the id it corrects would leave both
        // standing as Known, one per member's client: one that says a Known
        // fact again but for a "not" or a number replaces it, as a yes to a
        // question does.
        const corrected = replaces === undefined ? findCorrected(fact, existing) : undefined
        const target = replaces ?? corrected?.id
        const by = ctx.member?.id ?? null
        const row = target === undefined ? await addMemory(fact, by) : await replaceMemory(fact, by, target)
        if (!row) return movedOn(target!)
        const overlapping = similar
          .filter((s) => s.row.id !== target)
          .map((s) => ({ id: s.row.id, fact: s.row.content }))
        return {
          id: row.id,
          stored: fact,
          ...(target !== undefined ? { replaced: target } : {}),
          ...(corrected ? { replaced_fact: corrected.content } : {}),
          ...(overlapping.length
            ? { possibly_overlapping: overlapping, note: 'If one of these is now out of date, call forget with its id.' }
            : {}),
        }
      },
    }),

    recall: tool({
      description:
        "List the household's shared facts as every member's assistant sees them now. hearth_context carries the newest few dozen; this reaches the rest. " +
        "Other members' assistants file and correct facts too, so recall again rather than relying on an earlier read, or on your own memory of the household.",
      inputSchema: z.object({
        contains: z.string().optional().describe('Optional case-insensitive filter'),
      }),
      execute: async ({ contains }) => {
        // The filter runs over every current fact, not a newest page of them:
        // the oldest facts are often the most basic, and they are the first to
        // drop out of the few dozen hearth_context carries.
        const rows = await listMemories(RECALL_LIMIT + 1, contains)
        return {
          as_of: formatLocal(ctx.now),
          memories: rows.slice(0, RECALL_LIMIT).map((m) => ({ id: m.id, fact: m.content })),
          ...(rows.length > RECALL_LIMIT
            ? { note: `Only the newest ${RECALL_LIMIT} are listed. Pass contains to reach older ones.` }
            : {}),
        }
      },
    }),

    forget: tool({
      description:
        "Retire a fact from the household's shared memory by id, when it is wrong or no longer true. It leaves the Known facts but is kept as history. " +
        'If someone else has already forgotten or corrected it, nothing changes and you are told what stands now.',
      inputSchema: z.object({ id: z.number().int() }),
      execute: async ({ id }) => {
        const row = await deleteMemory(id)
        if (row) return { forgotten: id, fact: row.content }
        const fate = await memoryFate(id)
        if (!fate) return { error: `There is no fact ${id}.` }
        return fate.current
          ? {
              skipped: true,
              already_replaced_by: { id: fate.current.id, fact: fate.current.content },
              note: `Fact ${id} was already corrected; forget ${fate.current.id} too if that is no longer true either.`,
            }
          : { skipped: true, already_forgotten: id }
      },
    }),

    unsure: tool({
      description:
        'Put a would-be household fact to the family as a question instead of filing it: when nobody has said who it is about, or it rests on a notice, bill, booking or email rather than on a family member saying so. ' +
        'It is asked once, in the next morning brief and on Home, and filed only on a yes.',
      inputSchema: z.object({
        question: z
          .string()
          .describe('The question as the family will read it, e.g. "Who attends <school>? A tuition notice named <name>."'),
        fact: z.string().describe('The fact to file if the answer is yes, self-contained, as remember would take it'),
      }),
      execute: async ({ question, fact }) => {
        // A question about something already Known is not a question.
        const top = rankSimilar(fact, await listMemories(500))[0]
        if (top && top.score >= DUPLICATE) return { asked: false, already_known: { id: top.row.id, fact: top.row.content } }
        const { row, fresh } = await askQuestion({ question, candidate: fact })
        return fresh
          ? { asked: true, question_id: row.id }
          : { asked: false, already_asked: { question_id: row.id, question: row.question } }
      },
    }),

    answer_question: tool({
      description:
        'Settle one of the open questions from hearth_context once a family member answers it. Pass fact for a yes or a correction, written as the fact to keep in their words; leave it out for a no.',
      inputSchema: z.object({
        id: z.number().int(),
        fact: z.string().optional().describe('The fact to keep, in the words of the answer; omit for a no'),
      }),
      execute: async ({ id, fact }) => {
        const settled = await answerQuestion(id, fact?.trim() || null, ctx.member?.id ?? null)
        if (!settled) return { error: `Question ${id} is not open.` }
        if (!settled.memory) return { dismissed: id }
        return {
          kept: settled.memory.content,
          memory_id: settled.memory.id,
          ...(settled.replaced ? { replaced: settled.replaced } : {}),
        }
      },
    }),
  }
}
