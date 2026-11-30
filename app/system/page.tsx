import { requireAdmin } from '@/lib/auth/session'
import { hydrateSecrets } from '@/lib/settings'
import { gatherStats } from '@/lib/stats'
import { Shell } from '../shell'
import { Stat, Empty } from '../ui'
import { Denied } from '../denied'

export const dynamic = 'force-dynamic'

export default async function SystemPage() {
  const session = await requireAdmin()
  if (!session) return <Denied />

  await hydrateSecrets()
  const stats = await gatherStats()
  const t = stats.totals

  return (
    <Shell session={session} here="/system" footnote={`Times are the household's, ${stats.timezone}.`}>
      <div className="strip">
        <Stat value={t.members} label="Family" note={`${t.admins} admin`} />
        <Stat value={t.connections} label="Calendars linked" />
        <Stat value={t.keys} label="MCP keys" />
        <Stat value={t.events} label="On the calendar" />
        <Stat value={t.memories} label="Remembered" note="listed on Home" />
      </div>

      <section>
        <h2>Changes, last fortnight</h2>
        <div className="panel">
          {stats.activity.every((d) => d.changes === 0) ? (
            <Empty>Nothing changed in the last fortnight.</Empty>
          ) : (
            <>
              <Spark data={stats.activity} />
              <p className="empty">What members changed each day, through their MCP clients or on Home.</p>
            </>
          )}
        </div>
      </section>

      <section>
        <h2>MCP keys</h2>
        <div className="panel">
          {stats.keys.length === 0 ? (
            <Empty>No keys yet. Each member makes their own on Home.</Empty>
          ) : (
            <>
              <ul className="listing">
                {stats.keys.map((k) => (
                  <li key={k.id}>
                    <span className="title">
                      {k.label} <span className="tag none">{k.member}</span>
                    </span>
                    <span className="meta">
                      made {k.created} · {k.lastUsed ? `last used ${k.lastUsed}` : 'not used yet'}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="empty" style={{ marginTop: '0.8rem' }}>
                A key is revoked by its member on Home; removing or revoking the member revokes every key of theirs.
              </p>
            </>
          )}
        </div>
      </section>
    </Shell>
  )
}

function Spark({ data }: { data: { day: string; changes: number }[] }) {
  const peak = Math.max(...data.map((d) => d.changes), 1)
  // A quiet day draws nothing. Giving zero a minimum height turned every empty
  // day into a stub that read as activity.
  const bar = (n: number) => ({ height: `${Math.max((n / peak) * 100, 3)}%` })

  return (
    <div className="spark" role="img" aria-label="Changes per day over the last fortnight">
      {data.map((d) => (
        <div key={d.day} className="spark-day" title={`${d.day}: ${d.changes} ${d.changes === 1 ? 'change' : 'changes'}`}>
          {d.changes > 0 ? <i className="asked" style={bar(d.changes)} /> : <i className="blank" />}
          <em>{d.day.slice(8)}</em>
        </div>
      ))}
    </div>
  )
}
