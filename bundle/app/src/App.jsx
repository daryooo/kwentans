import { useState } from 'react'
import PlayerView from './components/PlayerView.jsx'
import HostView from './components/HostView.jsx'
import './game.css'

/** Tiny hash-less router: ?join=CODE pre-fills the room; #host opens the dashboard. */
function routeFromUrl() {
  const q = new URLSearchParams(location.search)
  const join = (q.get('join') ?? '').toUpperCase()
  const host = location.hash === '#host' || q.get('role') === 'host'
  return { view: host ? 'host' : 'play', join }
}

export default function App() {
  const [{ view, join }] = useState(routeFromUrl)
  const [tab, setTab] = useState(view)

  return (
    <>
      <nav className="role-switch">
        <button className={tab === 'play' ? 'on' : ''} onClick={() => setTab('play')}>🎴 Play</button>
        <button className={tab === 'host' ? 'on' : ''} onClick={() => setTab('host')}>🎛️ Host</button>
      </nav>
      {tab === 'play'
        ? <PlayerView initialRoom={join} />
        : <HostView />}
    </>
  )
}
