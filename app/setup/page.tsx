import { requireMember } from '@/lib/auth/session'
import { hydrateSecrets } from '@/lib/settings'
import { allowedMembers } from '@/lib/db/queries'
import { timezone, units } from '@/lib/env'
import { Shell } from '../shell'
import { SignIn } from '../sign-in'
import { Denied } from '../denied'
import { SetupWizard } from '../setup-wizard'

export const dynamic = 'force-dynamic'

/**
 * The first-run walkthrough: everything between "deployed" and "the family is
 * using it", in order. Home sends an admin here while the household has
 * nobody in it; it stays reachable afterwards for adding people.
 */
export default async function SetupPage() {
  const session = await requireMember()
  if (!session) return <SignIn />
  if (session.role !== 'admin') return <Denied />

  await hydrateSecrets()
  const people = await allowedMembers()

  return (
    <Shell session={session} here="/setup">
      <SetupWizard
        members={people.map((m) => ({ name: m.name, email: m.email, isAdmin: m.isAdmin }))}
        timezone={timezone()}
        units={units()}
      />
    </Shell>
  )
}
