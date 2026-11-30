'use client'

import { useState } from 'react'

type Person = { name: string; email: string | null; isAdmin: boolean }

async function post(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error ?? 'That did not work.')
  return data
}

export function SetupWizard({
  members: initialMembers,
  timezone: initialTz,
  units: initialUnits,
}: {
  members: Person[]
  timezone: string
  units: string
}) {
  const [members, setMembers] = useState(initialMembers)
  const [busy, setBusy] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [notes, setNotes] = useState<Record<string, string>>({})

  const [person, setPerson] = useState({ name: '', email: '' })
  const [personAdmin, setPersonAdmin] = useState(initialMembers.length === 0)
  const [tz, setTz] = useState(initialTz)
  const [unit, setUnit] = useState(initialUnits)

  async function step(name: string, work: () => Promise<void>, done?: string) {
    setBusy(name)
    setErrors((e) => ({ ...e, [name]: '' }))
    setNotes((n) => ({ ...n, [name]: '' }))
    try {
      await work()
      if (done) setNotes((n) => ({ ...n, [name]: done }))
    } catch (err) {
      setErrors((e) => ({ ...e, [name]: err instanceof Error ? err.message : String(err) }))
    } finally {
      setBusy(null)
    }
  }

  const addPerson = () =>
    step(
      'family',
      async () => {
        // Access is said outright: adding someone here is letting them in,
        // and the list above shows only those who are. An address already in
        // the family names that person, who keeps their admin.
        const data = await post('/api/admin/members', {
          name: person.name,
          email: person.email.trim(),
          allowed: true,
          isAdmin: personAdmin || undefined,
        })
        setMembers(
          (data.members as (Person & { allowed: boolean })[])
            .filter((m) => m.allowed)
            .map((m) => ({ name: m.name, email: m.email, isAdmin: m.isAdmin })),
        )
        setPerson({ name: '', email: '' })
        setPersonAdmin(false)
      },
      'Added.',
    )

  const saveUnits = (value: string) =>
    step(
      'clock',
      async () => {
        await post('/api/admin/settings', { key: 'UNITS', value })
        setUnit(value)
      },
      'Saved.',
    )

  const saveTz = () =>
    step(
      'clock',
      async () => {
        try {
          new Intl.DateTimeFormat('en-AU', { timeZone: tz.trim() })
        } catch {
          throw new Error(`"${tz.trim()}" is not a timezone name. Try the Area/City form, like Australia/Melbourne.`)
        }
        await post('/api/admin/settings', { key: 'TIMEZONE', value: tz.trim() })
      },
      'Saved.',
    )

  const familyDone = members.length > 0
  const ready = familyDone

  const flash = (name: string) =>
    errors[name] ? (
      <p className="flash bad">{errors[name]}</p>
    ) : notes[name] ? (
      <p className="flash">{notes[name]}</p>
    ) : null

  return (
    <div className="wizard">
      <h1>Light the fire</h1>
      <p className="lede">
        A fresh deployment needs its family before anyone can use it; the rest is optional. Everything saves as you
        go, so it is safe to leave and come back.
      </p>

      <section>
        <h2>
          <i className={`stepdot${familyDone ? ' on' : ''}`} />1 · The family
        </h2>
        <div className="panel">
          <p className="empty">
            Hearth acts for recognised people only, each signing in here with their Google or Microsoft account. Add
            yourself first, then everyone else, by the address they sign in with. Admins can add more later from
            Settings.
          </p>
          {members.length > 0 ? (
            <ul className="listing" style={{ marginTop: '0.5rem' }}>
              {members.map((m) => (
                <li key={`${m.name}-${m.email ?? ''}`}>
                  <span className="title">
                    {m.name} {m.isAdmin ? <span className="tag admin">admin</span> : null}
                  </span>
                  <span className="meta mono">{m.email ?? 'no address yet'}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="wizard-row">
            <input
              placeholder="Name"
              value={person.name}
              onChange={(e) => setPerson({ ...person, name: e.target.value })}
            />
            <input
              placeholder="Email they sign in with"
              type="email"
              value={person.email}
              onChange={(e) => setPerson({ ...person, email: e.target.value })}
            />
            <label>
              <input type="checkbox" checked={personAdmin} onChange={(e) => setPersonAdmin(e.target.checked)} />
              admin
            </label>
            <button
              className="primary"
              disabled={busy === 'family' || !person.name.trim() || !person.email.trim()}
              onClick={addPerson}
            >
              Add
            </button>
          </div>
          {flash('family')}
        </div>
      </section>

      <section>
        <h2>
          <i className="stepdot on" />2 · The household clock
        </h2>
        <div className="panel">
          <p className="empty">
            Calendar entries mean this time wherever anyone happens to be reading, and the weather comes in these
            units.
          </p>
          <div className="wizard-row">
            <input value={tz} onChange={(e) => setTz(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && saveTz()} />
            <button disabled={busy === 'clock' || tz.trim() === ''} onClick={saveTz}>
              Save timezone
            </button>
          </div>
          <div className="wizard-row">
            <select
              className="picker-add inline"
              aria-label="Units"
              disabled={busy === 'clock'}
              value={unit}
              onChange={(e) => saveUnits(e.target.value)}
            >
              <option value="metric">metric</option>
              <option value="imperial">imperial</option>
            </select>
          </div>
          {flash('clock')}
        </div>
      </section>

      <section>
        <h2>
          <i className={`stepdot${ready ? ' on' : ''}`} />Then
        </h2>
        <div className="panel">
          <ul className="listing">
            <li>
              <span className="title">Connect an MCP client</span>
              <span className="meta">
                Each member signs in here, makes a key under Claude and other MCP clients on Home, and adds it to their
                client with the one line shown there. Clients that speak OAuth can sign in from the client instead.
              </span>
            </li>
            <li>
              <span className="title">Money, Notion, Jira, web search</span>
              <span className="meta">All optional, all in Settings, all live without a redeploy.</span>
            </li>
          </ul>
          <div className="wizard-row">
            <a className="btn" href="/" style={{ marginBottom: 0, flex: 1 }}>
              <span>{ready ? 'Done — go to the house' : 'Skip for now — go to the house'}</span>
              <span aria-hidden>→</span>
            </a>
          </div>
        </div>
      </section>
    </div>
  )
}
