# 🎯 Human Bingo

Self-hosted, $0-cost live icebreaker game (NothingToLose-style). Players join a room
from their phones, get a randomized 4×4 card of prompts, and stamp squares by entering
each other's Player Codes. The host runs the session and casts a TV leaderboard.

**Full feasibility analysis:** see [FEASIBILITY.md](./FEASIBILITY.md) — verdict: yes,
comfortably inside Supabase + Vercel free tiers for 70+ concurrent players.

## Stack
- **Frontend:** Vite + React 19 (static → Vercel Hobby, $0). No server layer.
- **Backend:** Supabase — Postgres + RLS + RPCs + Realtime (free tier).
- **Identity:** Supabase *Anonymous Sign-Ins* give each device a secret `auth.uid()`;
  the human-readable Player Code (e.g. `JANE22`) is only used socially, never for auth.

## Features implemented
| Area | What's in the box |
|---|---|
| Join | Room code or QR (`?join=CODE` deep link), anonymous sign-in, rejoin-safe |
| Cards | 4×4 grid, 16 distinct prompts, shuffled **server-side** (`join_session` RPC), no free space |
| Stamping | Modal → enter target Player Code → `stamp_square` RPC validates everything in SQL |
| Anti-cheat | DB trigger: max 1 stamp/sec per card · unique(square) · unique(prompt) per card · no self-stamp · one stamp per player-pair · all via SECURITY DEFINER RPC so the anon key can't be abused directly |
| Validation | Auto-validate **or** host approval toggle (`require_host_approval`); approvals tab with ✔/✖ |
| Win | Blackout = all 16 approved stamps → `players.blackout_at` + session finishes; realtime alert |
| Rankings | `get_prompt_rankings` RPC (`COUNT(*) GROUP BY prompt, code`) → "top connectors" per prompt, host/TV only |
| Host controls | Create room, start/pause/resume/end, prompt pool editor (locked during play), seed 40 starter prompts, live activity feed |
| TV mode | Dark display: QR, room code, live leaderboard, top contributors, blackout banner |
| Cleanup | `delete_old_sessions()` RPC to stay under free-tier storage |

## Repo layout
The repo root is `/workspace`. The frontend lives in `app/` directly under the root —
there is **no** extra `human-bingo/` subfolder. So from your home directory run
`cd /workspace/app`; from the repo root just run `cd app`.

```
supabase/migrations/001_schema.sql   # tables, RLS, triggers, RPCs — run once
app/                                 # Vite + React frontend
  src/lib/supabase.js                # client + RPC wrappers
  src/lib/seedPrompts.js             # starter prompt pool (40)
  src/components/PlayerView.jsx      # mobile player experience
  src/components/HostView.jsx        # dashboard + TV display mode
```

## Setup (~10 minutes)
1. **Create a Supabase project** (free tier).
2. **Enable Anonymous Sign-Ins:** Authentication → Providers → Anonymous → enable.
3. **Run the schema:** paste `supabase/migrations/001_schema.sql` into the SQL Editor
   (or `supabase db push`). It also adds `stamps`, `sessions`, `players` to the
   Realtime publication.
4. **Configure the app:**
   ```bash
   cd app
   cp .env.example .env.local   # fill in URL + anon key from Project Settings → API
   npm install
   npm run dev
   ```
5. Open the app → **Host** tab → *Create room* → *Seed 40 starter prompts* →
   share the QR/code → **Start**. Deploy `app/` to Vercel as a static site
   (framework preset: Vite) and set the two env vars there.

## Game rules (as enforced by the DB)
- One stamp per square and per prompt on each card.
- A pair of players can stamp each other only once per session.
- You cannot stamp your own card with your own code.
- Max 1 stamp per second per card (rate-limit trigger).
- Blackout (16/16 approved) wins and ends the session.

## Load-test note
Simulate load by opening N browser contexts calling `join_session` + `stamp_square`;
70 realtime sockets from one machine is well within both free tiers (see FEASIBILITY.md §1).
