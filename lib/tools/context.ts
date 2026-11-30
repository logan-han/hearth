import type { Member } from '../db/schema'
import type { ActivityVia } from '../activity'
import { UnconfirmedError } from '../deadline'
import { describeError } from '../errors'
import { appUrl } from '../env'

/** Ambient facts every tool needs: who is asking, and how. */
export type ToolContext = {
  member: Member | null
  memberName: string
  now: Date
  /** How this call came to be, for the member's record of what was changed. */
  via?: ActivityVia
}

export function requireMember(ctx: Pick<ToolContext, 'member'>): Member {
  if (!ctx.member) {
    throw new Error('This needs a family member: call it with a member\'s key, or sign in on the dashboard.')
  }
  return ctx.member
}

/** Where a member links, relinks or unlinks their accounts, and makes one read-only. */
export const connectPage = () => `${appUrl()}/connect`

/**
 * A write tool's result for what it caught. One whose request ran out of time
 * may have gone through all the same, so it is still an error to the caller,
 * which must check rather than say it is done or try again, and `maybe_done`
 * says so.
 */
export function writeFailure(e: unknown, describe: (e: unknown) => string = describeError) {
  return e instanceof UnconfirmedError
    ? { error: `${e.message} Check before trying it again.`, maybe_done: true as const }
    : { error: describe(e) }
}
