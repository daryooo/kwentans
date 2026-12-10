import { useEffect, useMemo, useState } from 'react'
import {
  supabase, createSession, setSessionStatus, listPrompts, addPrompt, deletePrompt,
  getLeaderboard, getPromptRankings, listSessionStamps, setStampApproval, friendlyError,
} from '../lib/supabase.js'
import { SEED_PROMPTS } from '../lib/seedPrompts.js'

const STATUS_LABEL = { lobby: 'Lobby', playing: 'Live', paused: 'Paused', finished: 'Finished' }

/** Host dashboard + TV display mode: pool editor, session controls, live feed, rankings. */
export default function HostView() {
  const [session, setSession] = useState(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const [players, setPlayers] = useState([])
  const [prompts, setPrompts] = useState([])
  const [newPrompt, setNewPrompt] = useState('')
  const [newCat, setNewCat] = useState('general')

  const [feed, setFeed] = useState([])          // recent stamps (live)
  const [pendingList, setPendingList] = useState([])
  const [leaderboard, setLeaderboard] = useState([])
  const [rankings, setRankings] = useState([])
  const [bingoAlert, setBingoAlert] = useState('')
  const [tv, setTv] = useState(false)
  const [tab, setTab] = useState('overview')    // overview | prompts | approvals | feed


  // ---------- host bootstrap ----------
  async function doCreate() {
    setBusy(true); setErr('')
    try {
      const s = await createSession()
      localStorage.setItem('hb_host_session', s.id)
      setSession(s)
    } catch (e) { setErr(friendlyError(e)) }
    finally { setBusy(false) }
  }

  useEffect(() => {
    // restore this browser's hosted session if still present
    const id = localStorage.getItem('hb_host_session')
    if (!id) return
    supabase.from('sessions').select('*').eq('id', id).maybeSingle()
      .then(({ data }) => { if (data) setSession(data) })
    listPrompts().then(setPrompts).catch(() => {})
  }, [])

  // ---------- data helpers ----------
  async function loadAll(s) {
    const [lb, rk, st] = await Promise.all([
      getLeaderboard(s.id), getPromptRankings(s.id), listSessionStamps(s.id),
    ])
    setLeaderboard(lb ?? [])
    setRankings(groupRankings(rk ?? []))
    setPendingList((st ?? []).filter((x) => !x.approved))
    setFeed((st ?? []).slice(-40).reverse())
  }

  function groupRankings(rows) {
    const byPrompt = {}
    for (const r of rows) {
      byPrompt[r.prompt_id] ??= { text: r.prompt_text, top: [] }
      if (byPrompt[r.prompt_id].top.length < 5) {
        byPrompt[r.prompt_id].top.push({ code: r.stamped_player_code, n: Number(r.times_used) })
      }
    }
    return Object.entries(byPrompt)
      .map(([id, v]) => ({ id, ...v }))
      .sort((a, b) =>
        b.top[0].n - a.top[0].n ||
        b.top.reduce((s, t) => s + t.n, 0) - a.top.reduce((s, t) => s + t.n, 0))
  }

  // ---------- realtime ----------
  useEffect(() => {
    if (!session) return
    let queued = false
    const queueRefresh = () => {           // debounce ~2 Hz to survive stamp bursts
      if (queued) return
      queued = true
      setTimeout(async () => { queued = false; try { await loadAll(session) } catch {} }, 400)
    }

    const ch = supabase
      .channel(`host-${session.id}`)
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'stamps', filter: `session_id=eq.${session.id}` },
        queueRefresh)
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'players', filter: `session_id=eq.${session.id}` },
        (p) => {
          setPlayers((prev) => [...prev, p.new])
          setBingoAlert(`${p.new.name} (${p.new.player_code}) joined! 👋`)
          setTimeout(() => setBingoAlert(''), 3000)
        })
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'players', filter: `session_id=eq.${session.id}` },
        (p) => {
          if (p.new.blackout_at && !p.old?.blackout_at) {
            setBingoAlert(`🎉 BLACKOUT — ${p.new.name} (${p.new.player_code}) completed all 16!`)
            setTimeout(() => setBingoAlert(''), 12000)
          }
          setPlayers((prev) => prev.map((x) => (x.id === p.new.id ? p.new : x)))
        })
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `id=eq.${session.id}` },
        (p) => setSession(p.new))
      .subscribe()

    ;(async () => {
      const { data } = await supabase.from('players').select('*')
        .eq('session_id', session.id).order('joined_at')
      setPlayers(data ?? [])
      queueRefresh()
    })()

    return () => supabase.removeChannel(ch)
  }, [session?.id])

  // ---------- actions ----------
  async function status(next) {
    setErr('')
    try {
      await setSessionStatus(session.id, next)
      setSession((s) => ({ ...s, status: next }))
    } catch (e) { setErr(friendlyError(e)) }
  }

  async function toggleApprovalMode() {
    const nextVal = !session.require_host_approval
    const { error } = await supabase.from('sessions')
      .update({ require_host_approval: nextVal }).eq('id', session.id)
    if (error) setErr(friendlyError(error))
    else setSession((s) => ({ ...s, require_host_approval: nextVal }))
  }

  async function seedPool() {
    setBusy(true); setErr('')
    try {
      for (const p of SEED_PROMPTS.slice(0, 40)) await addPrompt(p.text, p.category)
      setPrompts(await listPrompts())
    } catch (e) { setErr(friendlyError(e)) }
    finally { setBusy(false) }
  }

  async function submitPrompt(e) {
    e.preventDefault()
    if (!newPrompt.trim()) return
    try {
      const p = await addPrompt(newPrompt.trim(), newCat)
      setPrompts((prev) => [...prev, p])
      setNewPrompt('')
    } catch (e2) { setErr(friendlyError(e2)) }
  }

  async function removePrompt(id) {
    await deletePrompt(id)
    setPrompts((prev) => prev.filter((p) => p.id !== id))
  }

  async function approve(stampId, ok) {
    try {
      await setStampApproval(stampId, ok)
      if (!ok) await supabase.from('stamps').delete().eq('id', stampId)
      await loadAll(session)
    } catch (e) { setErr(friendlyError(e)) }
  }

  // ---------- derived ----------
  const joinUrl = useMemo(() => {
    if (!session) return ''
    const base = `${location.origin}${location.pathname}?join=${session.room_code}`
    return base
  }, [session])

  // ---------- no session yet ----------
  if (!session) {
    return (
      <div className="center-screen">
        <div className="panel">
          <h1>🎛️ Host a game</h1>
          <p className="sub">Creates a room you control from this device. Players join with the room code or QR.</p>
          {err && <div className="error">{err}</div>}
          <button disabled={busy} onClick={doCreate}>{busy ? 'Creating…' : 'Create room'}</button>
        </div>
      </div>
    )
  }

  // ---------- TV display mode ----------
  if (tv) {
    return (
      <div className="tv">
        {bingoAlert && <div className="tv-banner">{bingoAlert}</div>}
        <div className="tv-grid">
          <section className="tv-left">
            <h2>Join the game</h2>
            <div className="tv-code">{session.room_code}</div>
            <QrBox url={joinUrl} />
            <p className="tv-url">Scan or visit <b>{joinUrl.replace(/^https?:\/\//, '')}</b></p>
            <div className="tv-status">{STATUS_LABEL[session.status]} · {players.length} players</div>
          </section>
          <section className="tv-right">
            <h2>Leaderboard</h2>
            <ol className="tv-lb">
              {leaderboard.slice(0, 10).map((r) => (
                <li key={r.player_code}>
                  <span className="nm">{r.name} <em>{r.player_code}</em></span>
                  <span className="sc">{Number(r.stamps)}/16{r.blackout_at ? ' 🎉' : ''}</span>
                </li>
              ))}
            </ol>
            <h2>Top connectors</h2>
            <div className="tv-rank">
              {rankings.slice(0, 6).map((rp) => (
                <div key={rp.id} className="tv-rank-row">
                  <span className="pr">{rp.text}</span>
                  {rp.top.slice(0, 3).map((t) => (
                    <span key={t.code} className="chip">{t.code} ×{t.n}</span>
                  ))}
                </div>
              ))}
            </div>
          </section>
        </div>
        <button className="tv-exit" onClick={() => setTv(false)}>Exit display mode</button>
      </div>
    )
  }

  // ---------- host dashboard ----------
  const locked = session.status === 'playing' || session.status === 'finished'
  return (
    <div className="host-wrap">
      <header className="host-head">
        <div>
          <span className="room-label">Room</span>
          <span className="room-code">{session.room_code}</span>
          <span className={`badge badge-${session.status}`}>{STATUS_LABEL[session.status]}</span>
        </div>
        <div className="row">
          <button className="ghost" onClick={() => setTv(true)}>📺 Display mode</button>
          {session.status === 'lobby' && <button onClick={() => status('playing')}>▶ Start</button>}
          {session.status === 'playing' && <button className="ghost" onClick={() => status('paused')}>⏸ Pause</button>}
          {session.status === 'paused' && <button onClick={() => status('playing')}>▶ Resume</button>}
          {(session.status === 'playing' || session.status === 'paused') &&
            <button className="danger" onClick={() => status('finished')}>⏹ End game</button>}
        </div>
      </header>

      {bingoAlert && <div className="notice win big">{bingoAlert}</div>}
      {err && <div className="error">{err}</div>}

      <div className="host-stats">
        <Stat label="Players" value={players.length} />
        <Stat label="Stamps" value={feed.length} />
        <Stat label="Pending approval" value={pendingList.length} />
        <Stat label="Prompts in pool" value={`${prompts.length}${prompts.length < 16 ? ' ⚠️ need 16+' : ''}`} />
      </div>

      <label className="toggle">
        <input type="checkbox" checked={!!session.require_host_approval} onChange={toggleApprovalMode} />
        Require host approval for stamps {!session.require_host_approval && '(auto-validate)'}
      </label>

      <nav className="tabs">
        {['overview', 'prompts', 'approvals', 'feed'].map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t}{t === 'approvals' && pendingList.length ? ` (${pendingList.length})` : ''}
          </button>
        ))}
      </nav>

      {tab === 'overview' && (
        <div className="two-col">
          <section className="panel">
            <h3>🏆 Leaderboard</h3>
            <table className="tbl">
              <thead><tr><th>#</th><th>Player</th><th>Code</th><th>Stamps</th></tr></thead>
              <tbody>{leaderboard.map((r, i) => (
                <tr key={r.player_code} className={r.blackout_at ? 'win-row' : ''}>
                  <td>{i + 1}</td><td>{r.name}{r.blackout_at ? ' 🎉' : ''}</td>
                  <td><code>{r.player_code}</code></td><td>{Number(r.stamps)}/16</td>
                </tr>
              ))}</tbody>
            </table>
          </section>
          <section className="panel">
            <h3>⭐ Top contributors per prompt</h3>
            {rankings.length === 0 && <p className="muted">No stamps yet.</p>}
            {rankings.slice(0, 12).map((rp) => (
              <div key={rp.id} className="rank-row">
                <div className="rank-prompt">{rp.text}</div>
                <div>{rp.top.map((t) => <span key={t.code} className="chip">{t.code} ×{t.n}</span>)}</div>
              </div>
            ))}
          </section>
        </div>
      )}

      {tab === 'prompts' && (
        <section className="panel">
          <h3>Prompt pool {!locked ? '(editable)' : '(locked while game is live)'}</h3>
          {!locked && (
            <form onSubmit={submitPrompt} className="row inline">
              <input value={newPrompt} onChange={(e) => setNewPrompt(e.target.value)}
                maxLength={120} placeholder="e.g. Has been skydiving" required />
              <select value={newCat} onChange={(e) => setNewCat(e.target.value)}>
                {['general', 'talent', 'life', 'story', 'look', 'connection', 'skill'].map((c) =>
                  <option key={c}>{c}</option>)}
              </select>
              <button>Add</button>
              <button type="button" className="ghost" disabled={busy} onClick={seedPool}>Seed 40 starter prompts</button>
            </form>
          )}
          <ul className="prompt-list">
            {prompts.map((p, i) => (
              <li key={p.id}>
                <span className="pnum">{i + 1}</span>
                <span className="ptxt">{p.text}</span>
                <span className="pcat">{p.category}</span>
                {!locked && <button className="x" onClick={() => removePrompt(p.id)} aria-label="remove">✕</button>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {tab === 'approvals' && (
        <section className="panel">
          <h3>Stamps awaiting approval</h3>
          {pendingList.length === 0 && <p className="muted">Nothing pending. ✅</p>}
          <ul className="approve-list">
            {pendingList.map((s) => (
              <li key={s.id}>
                <b>{s.stamped_player_code}</b> stamped for square {s.square_index + 1}
                <span className="muted"> at {new Date(s.created_at).toLocaleTimeString()}</span>
                <span className="row">
                  <button onClick={() => approve(s.id, true)}>✔ Approve</button>
                  <button className="danger" onClick={() => approve(s.id, false)}>✖ Reject</button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {tab === 'feed' && (
        <section className="panel">
          <h3>Live activity</h3>
          <ul className="feed">
            {feed.map((s) => (
              <li key={s.id}>
                <time>{new Date(s.created_at).toLocaleTimeString()}</time>
                {' '}square {s.square_index + 1} stamped with <b>{s.stamped_player_code}</b>
                {!s.approved && ' ⏳'}
              </li>
            ))}
            {feed.length === 0 && <li className="muted">No stamps yet.</li>}
          </ul>
        </section>
      )}
    </div>
  )
}

function Stat({ label, value }) {
  return <div className="stat"><b>{value}</b><span>{label}</span></div>
}

function QrBox({ url }) {
  const [svg, setSvg] = useState('')
  useEffect(() => {
    if (!url) return
    import('qrcode').then((QRCode) => {
      QRCode.default.toString(url, { type: 'svg', margin: 1, width: 220 })
        .then(setSvg).catch(() => {})
    })
  }, [url])
  return <div className="qr" dangerouslySetInnerHTML={{ __html: svg }} />
}
