# Feasibility Analysis — Custom Human Bingo (NothingToLose-style)

**Verdict: YES — this is feasible, and the free-tier budget is realistic.**
Below is a point-by-point check against Supabase + Vercel free-tier limits
(as of 2026), plus the few places where you'll need to make design choices.

---

## 1. Scale: 70+ concurrent players for 2 hours

| Resource | Free tier limit | Your load | Headroom |
|---|---|---|---|
| Supabase DB connections | ~60 concurrent pooled (Supavisor transaction mode) | Players don't hold DB connections; only API calls do | ✅ Fine with connection pooling |
| Supabase Realtime channels | 200 concurrent connections | ~71 clients (70 players + host + TV) | ✅ Under limit |
| Realtime messages/sec | ~100 msgs/s per project | Stamps are sparse (see math below) | ✅ Comfortable |
| Vercel bandwidth | 100 GB/month | Static JS/CSS ≈ 300 KB × a few thousand visits | ✅ Trivial |
| Vercel serverless invocations | Generous on Hobby | You can do almost everything client-side | ✅ |

**Stamp-rate math:** even if all 70 players stamp once every 5 seconds,
that's 14 inserts/sec → 14 broadcast messages/sec. Realtime handles this easily.
The activity feed should **debounce/throttle UI updates** (batch renders at ~4 Hz)
so 70 phones don't thrash the TV view.

**One caveat:** Vercel Hobby plan forbids *commercial* use. For a private party,
fine. If this ever becomes a paid product, move hosting to Cloudflare Pages or
Supabase Storage (both have non-commercial-restricted free tiers).

## 2. Cost: $0 — confirmed achievable

- Supabase free: 500 MB DB, 2 GB bandwidth, 1 GB realtime. Your data is pure text:
  a stamp row is ~100 bytes. A 2-hour party with 5,000 stamps ≈ 0.5 MB. ✅
- **Housekeeping requirement:** free-tier projects **pause after 7 days of inactivity**.
  Not an issue for event-driven usage, but add a "wake up / seed" step before each party,
  and a cleanup RPC (`delete_old_sessions`) so paused-resumed projects stay small.

## 3. Data model — solid, with three additions

Your schema (sessions, players, prompts, cards, stamps) is correct. Recommended changes:

1. **`stamps` uniqueness:** add `UNIQUE (card_id, prompt_id)` — one stamp per square,
   enforced by the DB, not just app logic. Also `CHECK (stamped_player_code <> stamper code)`
   to prevent self-stamping.
2. **Rate limiting belongs in the DB, not middleware:** a Postgres trigger that rejects
   inserts where the same `card_id` stamped less than 1 second ago. This survives
   anyone hammering your REST endpoint directly (the public anon key is readable by
   everyone — assume they will).
3. **Card generation as an RPC** (`generate_card(session_id, player_id)`): shuffle
   server-side, guarantee the center is the free space, and store the card as
   `uuid[]` (16 elements, index = position) rather than a JSON array — smaller,
   indexable, and type-safe.

## 4. Security model — the part most clones get wrong

With RLS enabled and only the `anon` key exposed:

- `players` insert: allowed if `session_id` exists and status = 'waiting'/'playing'
  and code is unique per session.
- `stamps` insert: allowed if you own the card (`stamper_player_id` matches a player
  row you can prove ownership of — see below) and the target code exists in the session.
- **Player identity problem:** a Player Code like `JANE22` is guessable/spoofable.
  Minimal fix: on join, return a random `join_secret` stored on the player row;
  stamps must include it (checked by an RPC `submit_stamp(p_code, secret, prompt_id)`).
  Full fix: Supabase Auth anonymous sign-ins (supported, free) give each device a JWT.
- Rankings RPC (`get_prompt_rankings`) runs `SECURITY DEFINER` with `COUNT(*) GROUP BY
  stamped_player_code, prompt_id` — exactly as you described. Works fine; add
  `RETURN TABLE` with a top-N limit (e.g., top 5 per prompt) to keep payloads tiny.

## 5. Realtime design

- One channel per session: `postgres_changes` on `stamps` filtered by `session_id`.
  70 subscribers × 1 table = well within free limits.
- Broadcast vs. DB-changes: use **DB changes** for stamps (source of truth, replay-safe)
  and optionally **broadcast** for ephemeral events (bingo alert, pause banner) to avoid
  extra rows.
- Host controls (start/pause/lock prompts) are just updates to `sessions.status` —
  every client reacts via the same channel. Locked-during-play enforcement goes in RLS:
  `prompts` editable only when `sessions.status = 'setup'`.

## 6. Win detection

Don't trust the client's "I got bingo!" claim blindly — but you also don't need heavy
logic. Two options:

- **Auto:** RPC recomputes lines from `stamps` for that card (8 possible lines on a 4×4
  with free center; trivially cheap). Called when client claims bingo; host view shows
  verified winner. Recommended.
- **Manual toggle:** if `sessions.require_host_approval`, winner enters a pending state
  and the host taps confirm. Support both with one boolean column.

## 7. Stack recommendation

- **Vite + React + TypeScript**, Tailwind (mobile-first player view, TV display mode).
- `@supabase/supabase-js` directly from the browser — no Next.js API layer needed,
  which keeps you firmly inside both free tiers.
- QR code generated client-side (`qrcode` npm package) pointing at
  `yoursite.vercel.app/join?room=CODE`.
- Testing tip: simulate load with a script that opens N Realtime sockets and inserts
  stamps at 1/sec — 70 concurrent websockets from one machine is easy to fake locally.

## 8. Risks & mitigations (honest list)

| Risk | Severity | Mitigation |
|---|---|---|
| Free-tier project pauses mid-week before event | Low | Wake project 1 day before; health-check script |
| Anon key abused (fake stamps) | Medium | `submit_stamp` RPC + join secret + rate-limit trigger |
| >200 realtime connections (party grows) | Low | Fallback: poll `/rest/v1/stamps?...&limit=50` every 2s |
| Code collisions (two JANE22) | Low | DB unique constraint + retry with suffix (JANE22-B) |
| Vercel Hobby non-commercial clause | Situational | Switch host if monetized |

## Conclusion

Every mechanic you listed — randomized 4×4 cards, code-based stamping, host approval,
prompt rankings via `COUNT(*) GROUP BY`, realtime leaderboard, QR joining, TV mode —
maps cleanly onto Supabase primitives (RLS + RPC + Realtime) and a static Vercel frontend.
70 concurrent users is roughly **a third** of the free Realtime connection cap and two
orders of magnitude below what the text-only data model stresses. The only genuinely
under-specified pieces in your plan are **player authentication** (section 4) and
**win verification** (section 6); resolve those and the architecture is sound.

### Suggested build order
1. Schema + RLS + RPCs (`generate_card`, `submit_stamp`, `get_prompt_rankings`, `check_bingo`)
2. Join flow + card rendering (mobile)
3. Stamping modal + realtime feed
4. Host dashboard (pool editor, start/pause, approvals)
5. TV display mode (QR, rankings, bingo alerts)
6. Load test with a scripted 70-client simulator
