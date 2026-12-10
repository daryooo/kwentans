import { useEffect, useMemo, useState } from 'react'
import {
  supabase, joinSession, stampSquare, getSessionByCode, friendlyError,
} from '../lib/supabase.js'

/** Player experience: join by room code → see your code → 4x4 card → stamp flow. */
export default function PlayerView({ initialRoom }) {
  const [room, setRoom] = useState((initialRoom || '').toUpperCase())
  const [name, setName] = useState('')
  const [state, setState] = useState('join') // join | waiting | playing | done
  const [game, setGame] = useState(null)      // { session, player, card }
  const [stamps, setStamps] = useState([])
  const [promptTexts, setPromptTexts] = useState({})
  const [modal, setModal] = useState(null)    // square index
  const [codeInput, setCodeInput] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [toast, setToast] = useState('')
  const [pending, setPending] = useState(0)      // stamps awaiting host approval

  const promptIds = game?.card?.prompt_ids ?? []
  const myStamps = useMemo(() => {
    const m = {}
    for (const s of stamps) if (s.approved) m[s.square_index] = s
    return m
  }, [stamps])
  const approvedCount = Object.keys(myStamps).length
  useEffect(() => {
    setPending(stamps.filter((s) => !s.approved).length)
  }, [stamps])

  // Load prompt texts once we have a card
  useEffect(() => {
    if (!promptIds.length) return
    supabase.from('prompts').select('id,text')
      .in('id', promptIds)
      .then(({ data }) => {
        const map = {}
        for (const p of data ?? []) map[p.id] = p.text
        setPromptTexts(map)
      })
  }, [promptIds.join(',')])

  // Realtime: own stamps + session status
  useEffect(() => {
    if (!game) return
    const ch = supabase
      .channel(`player-${game.session.id}`)
      .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'stamps',
          filter: `card_id=eq.${game.card.id}` },
        (p) => setStamps((prev) => [...prev, p.new]))
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'stamps',
          filter: `card_id=eq.${game.card.id}` },
        (p) => setStamps((prev) => prev.map((s) => (s.id === p.new.id ? p.new : s))))
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'sessions',
          filter: `id=eq.${game.session.id}` },
        (p) => {
          setGame((g) => ({ ...g, session: p.new }))
          if (p.new.status === 'finished') setState('done')
          if (p.new.status === 'paused') setState('waiting')
          if (p.new.status === 'playing') setState('playing')
        })
      .subscribe()
    return () => supabase.removeChannel(ch)
  }, [game?.session?.id])

  async function doJoin(e) {
    e.preventDefault()
    setErr(''); setBusy(true)
    try {
      const g = await joinSession(room, name)
      setGame(g)
      // hydrate existing stamps (rejoin case)
      const { data } = await supabase.from('stamps')
        .select('*').eq('card_id', g.card.id)
      setStamps(data ?? [])
      setState(g.session.status === 'playing' ? 'playing' : 'waiting')
    } catch (e2) { setErr(friendlyError(e2)) }
    finally { setBusy(false) }
  }

  async function doStamp(e) {
    e.preventDefault()
    setBusy(true); setErr('')
    try {
      await stampSquare(game.session.id, game.card.id, modal, codeInput)
      setModal(null); setCodeInput('')
      flash(game.session.require_host_approval ? 'Sent to host for approval ⏳' : 'Stamped! ✅')
    } catch (e2) { setErr(friendlyError(e2)) }
    finally { setBusy(false) }
  }

  function flash(msg) { setToast(msg); setTimeout(() => setToast(''), 2500) }

  // ---------- JOIN SCREEN ----------
  if (!game) {
    return (
      <div className="center-screen">
        <form onSubmit={doJoin} className="panel">
          <h1>🎯 Human Bingo</h1>
          <p className="sub">Find people who match your squares. Blackout wins.</p>
          <label>Room code
            <input value={room} onChange={(e) => setRoom(e.target.value.toUpperCase())}
              maxLength={8} placeholder="ABC123" autoCapitalize="characters" required />
          </label>
          <label>Your name
            <input value={name} onChange={(e) => setName(e.target.value)}
              maxLength={24} placeholder="Jane" required />
          </label>
          {err && <div className="error">{err}</div>}
          <button disabled={busy}>{busy ? 'Joining…' : 'Join room'}</button>
        </form>
      </div>
    )
  }

  // ---------- WAITING / PLAYING / DONE ----------
  return (
    <div className="player-wrap">
      <header className="player-head">
        <div>
          <div className="your-code-label">Your code — show this to others</div>
          <div className="your-code">{game.player.player_code}</div>
        </div>
        <div className="progress">
          <span>{approvedCount}/16{pending > 0 ? ` · ${pending} pending ⏳` : ''}</span>
          <div className="bar"><i style={{ width: `${(approvedCount / 16) * 100}%` }} /></div>
        </div>
      </header>

      {state === 'waiting' && (
        <div className="notice">Waiting for the host to start the game…</div>
      )}
      {game.session.require_host_approval && state === 'playing' && (
        <div className="notice small">Host approval is ON — stamps count once approved.</div>
      )}
      {state === 'done' && (
        <div className="notice win">Game finished! {approvedCount === 16 ? 'You got BLACKOUT 🎉' : `Final score: ${approvedCount}/16`}</div>
      )}

      <div className="grid4">
        {promptIds.map((pid, i) => {
          const st = myStamps[i]
          return (
            <button key={i}
              className={`square ${st ? 'stamped' : ''}`}
              disabled={!!st || state !== 'playing'}
              onClick={() => { setModal(i); setErr('') }}>
              <span className="idx">{i + 1}</span>
              <span className="ptext">{promptTexts[pid] ?? '…'}</span>
              {st && <span className="stamp-mark">✔ {st.stamped_player_code}</span>}
            </button>
          )
        })}
      </div>

      {modal !== null && (
        <div className="modal-bg" onClick={() => setModal(null)}>
          <form onSubmit={doStamp} className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{promptTexts[promptIds[modal]]}</h3>
            <p>Enter the code of the person who matches:</p>
            <input value={codeInput} onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
              maxLength={8} placeholder="JANE22" autoFocus autoCapitalize="characters" required />
            {err && <div className="error">{err}</div>}
            <div className="row">
              <button type="button" className="ghost" onClick={() => setModal(null)}>Cancel</button>
              <button disabled={busy}>{busy ? '…' : 'Stamp it 🔏'}</button>
            </div>
          </form>
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
