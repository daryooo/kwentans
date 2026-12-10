import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL
const anon = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!url || !anon) {
  console.warn('Missing VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY — copy .env.example to .env.local')
}

export const supabase = createClient(url ?? 'http://localhost:54321', anon ?? 'anon-key', {
  auth: { persistSession: true, autoRefreshToken: true },
})

let anonReady = null
/** Anonymous sign-in gives each device a stable secret identity (anti-spoofing). */
export function ensureAnon() {
  if (!anonReady) {
    anonReady = (async () => {
      const { data } = await supabase.auth.getSession()
      if (data.session) return data.session
      const { data: d2, error } = await supabase.auth.signInAnonymously()
      if (error) throw error
      return d2.session
    })().catch((e) => { anonReady = null; throw e })
  }
  return anonReady
}

// ---------- RPC wrappers ----------
export async function createSession() {
  await ensureAnon()
  const { data, error } = await supabase.rpc('create_session')
  if (error) throw error
  return data
}

export async function joinSession(room, name) {
  await ensureAnon()
  const { data, error } = await supabase.rpc('join_session', { p_room: room, p_name: name })
  if (error) throw error
  return data // { session, player, card }
}

export async function stampSquare(sessionId, cardId, square, code) {
  const { data, error } = await supabase.rpc('stamp_square', {
    p_session: sessionId, p_card: cardId, p_square: square, p_code: code,
  })
  if (error) throw error
  return data
}

export async function getLeaderboard(sessionId) {
  const { data, error } = await supabase.rpc('get_leaderboard', { p_session: sessionId })
  if (error) throw error
  return data
}

export async function getPromptRankings(sessionId) {
  const { data, error } = await supabase.rpc('get_prompt_rankings', { p_session: sessionId })
  if (error) throw error
  return data
}

export async function setSessionStatus(sessionId, status) {
  const { error } = await supabase.rpc('set_session_status', { p_session: sessionId, p_status: status })
  if (error) throw error
}

export async function listPrompts() {
  const { data, error } = await supabase.from('prompts').select('*').order('created_at')
  if (error) throw error
  return data
}

export async function addPrompt(text, category = 'general') {
  const { data, error } = await supabase.rpc('add_prompt', { p_text: text, p_category: category })
  if (error) throw error
  return data
}

export async function deletePrompt(id) {
  const { error } = await supabase.rpc('delete_prompt', { p_id: id })
  if (error) throw error
}

/** Host-only: list this session's stamps (RLS lets only the host read them all). */
export async function listSessionStamps(sessionId) {
  const { data, error } = await supabase
    .from('stamps').select('*').eq('session_id', sessionId).order('created_at')
  if (error) throw error
  return data ?? []
}

/** Host approval toggle — flips pending stamps to approved and runs blackout check. */
export async function setStampApproval(stampId, approve) {
  const { error } = await supabase.rpc('set_stamp_approval', { p_stamp: stampId, p_approve: approve })
  if (error) throw error
}

export async function getSessionByCode(room) {
  const { data, error } = await supabase
    .from('sessions').select('*').eq('room_code', room.toUpperCase()).maybeSingle()
  if (error) throw error
  return data
}

export function friendlyError(e) {
  const m = e?.message ?? ''
  const map = {
    ROOM_NOT_FOUND: "Room not found — check the code.",
    GAME_OVER: 'This game has finished.',
    GAME_NOT_LIVE: "Game isn't live yet — wait for the host to start.",
    NOT_ENOUGH_PROMPTS: 'Host needs at least 16 prompts in the pool.',
    NO_SELF_STAMP: "That's your own code!",
    ALREADY_STAMPED: 'Square already stamped.',
    PAIR_ALREADY_STAMPED: "You've already stamped this person. Find someone new!",
    RATE_LIMITED: 'Slow down — one stamp per second max.',
    BAD_CARD: 'Card mismatch — rejoin the room.',
    NOT_A_PLAYER: 'You are not in this room anymore.',
  }
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k]
  return m || 'Something went wrong.'
}
