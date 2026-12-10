-- ============================================================
-- Human Bingo — Supabase schema (Phase 1)
-- Run in Supabase SQL Editor, or: supabase db push
-- ============================================================

create extension if not exists pgcrypto; -- gen_random_uuid

-- ---------- PROMPTS (master pool, global) ----------
create table if not exists public.prompts (
  id         uuid primary key default gen_random_uuid(),
  text       text not null check (char_length(text) between 3 and 120),
  category   text not null default 'general',
  difficulty int  not null default 1 check (difficulty between 1 and 3),
  created_at timestamptz not null default now()
);

-- ---------- SESSIONS ----------
create table if not exists public.sessions (
  id           uuid primary key default gen_random_uuid(),
  room_code    text unique not null,             -- e.g. "K7QX2M"
  status       text not null default 'lobby'
               check (status in ('lobby','playing','paused','finished')),
  require_host_approval boolean not null default false,
  host_id      uuid not null,                    -- auth.users id (anonymous host)
  created_at   timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz
);

-- ---------- PLAYERS ----------
-- Two identities per player:
--   auth_user_id : Supabase anonymous sign-in id (secret, never shared)
--   player_code  : 6-char public code (e.g. JANE22) shown to others for stamping
create table if not exists public.players (
  id            uuid primary key default gen_random_uuid(),
  session_id    uuid not null references public.sessions(id) on delete cascade,
  auth_user_id  uuid not null,
  name          text not null check (char_length(name) between 1 and 24),
  player_code   text not null,                   -- display/share code, unique per session
  join_secret   uuid not null default gen_random_uuid(), -- fallback auth token
  joined_at     timestamptz not null default now(),
  blackout_at   timestamptz,                     -- set when 16/16 completed
  unique (session_id, auth_user_id),
  unique (session_id, player_code)
);

-- ---------- CARDS (one 4x4 grid per player; NO free center) ----------
create table if not exists public.cards (
  id         uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  player_id  uuid not null references public.players(id) on delete cascade,
  prompt_ids uuid[] not null check (array_length(prompt_ids,1) = 16),
  created_at timestamptz not null default now(),
  unique (session_id, player_id)                 -- one card per player
);

-- ---------- STAMPS ----------
create table if not exists public.stamps (
  id                  uuid primary key default gen_random_uuid(),
  session_id          uuid not null references public.sessions(id) on delete cascade,
  card_id             uuid not null references public.cards(id) on delete cascade,
  stamper_player_id   uuid not null references public.players(id) on delete cascade,
  prompt_id           uuid not null references public.prompts(id),
  square_index        int  not null check (square_index between 0 and 15),
  stamped_player_code text not null,             -- entered by the stamper
  stamped_player_id   uuid references public.players(id) on delete set null,
  approved            boolean not null default true,
  created_at          timestamptz not null default now(),
  unique (card_id, square_index),                -- one stamp per square
  unique (card_id, prompt_id),                   -- one stamp per prompt
  check (stamped_player_code <> '')
);
create index if not exists idx_stamps_session on public.stamps(session_id, created_at desc);
create index if not exists idx_stamps_prompt  on public.stamps(prompt_id, stamped_player_code);

-- ---------- HELPERS ----------
create or replace function public.current_player(p_session uuid)
returns public.players language sql stable security definer as $$
  select * from public.players
  where session_id = p_session and auth_user_id = auth.uid()
  limit 1;
$$;

-- ---------- RATE LIMIT TRIGGER (max 1 stamp/sec per card) ----------
create or replace function public.enforce_stamp_rate()
returns trigger language plpgsql as $$
declare
  last_ts timestamptz;
begin
  select max(created_at) into last_ts
  from public.stamps where card_id = new.card_id;
  if last_ts is not null and last_ts > now() - interval '1 second' then
    raise exception 'RATE_LIMITED';
  end if;
  return new;
end $$;

drop trigger if exists trg_stamp_rate on public.stamps;
create trigger trg_stamp_rate
  before insert on public.stamps
  for each row execute function public.enforce_stamp_rate();

-- ---------- RPC: create_session ----------
create or replace function public.create_session()
returns public.sessions language plpgsql security definer as $$
declare
  s public.sessions;
  code text;
begin
  code := upper(substr(translate(gen_random_uuid()::text,'abcdefghijklmnopqrstuvwxyz-',''),1,6));
  if char_length(code) < 4 then
    code := upper(substr(replace(gen_random_uuid()::text,'-',''),1,6));
  end if;
  begin
    insert into public.sessions(room_code, host_id)
    values (code, auth.uid())
    returning * into s;
  exception when unique_violation then
    insert into public.sessions(room_code, host_id)
    values (upper(substr(replace(gen_random_uuid()::text,'-',''),1,6)), auth.uid())
    returning * into s;
  end;
  return s;
end $$;

-- ---------- RPC: join_session ----------
create or replace function public.join_session(p_room text, p_name text)
returns jsonb language plpgsql security definer as $$
declare
  s public.sessions;
  p public.players;
  c public.cards;
  base text;
  candidate text;
  n int := 0;
  picks uuid[];
begin
  select * into s from public.sessions where room_code = upper(trim(p_room));
  if s.id is null then raise exception 'ROOM_NOT_FOUND'; end if;
  if s.status = 'finished' then raise exception 'GAME_OVER'; end if;

  -- reuse existing player if rejoining with same auth id
  select * into p from public.players
   where session_id = s.id and auth_user_id = auth.uid();
  if p.id is null then
    -- derive a readable code: NAME + digits, uniquified per session
    base := upper(regexp_replace(coalesce(p_name,'PLAYER'), '[^A-Za-z]', '', 'g'));
    base := substr(base, 1, 4);
    if length(base) < 2 then base := 'P' || substr(md5(auth.uid()::text),1,3); end if;

    candidate := base || to_char((floor(random()*90)+10)::int, '00');
    loop
      exit when not exists (select 1 from public.players
                            where session_id = s.id and player_code = candidate);
      candidate := base || to_char((floor(random()*9000)+1000)::int, '0000');
      n := n + 1;
      if n > 50 then raise exception 'CODE_EXHAUSTED'; end if;
    end loop;

    insert into public.players(session_id, auth_user_id, name, player_code)
    values (s.id, auth.uid(), trim(p_name), candidate)
    returning * into p;

    -- generate 4x4 card: 16 distinct prompts, shuffled server-side. No free space.
    select array_agg(id order by rnd) into picks
    from (
      select id, random() as rnd from public.prompts
      order by rnd limit 16
    ) x;
    if picks is null or array_length(picks,1) < 16 then
      raise exception 'NOT_ENOUGH_PROMPTS';
    end if;

    insert into public.cards(session_id, player_id, prompt_ids)
    values (s.id, p.id, picks) returning * into c;
  else
    select * into c from public.cards where player_id = p.id;
  end if;

  return jsonb_build_object('session', to_jsonb(s), 'player', to_jsonb(p), 'card', to_jsonb(c));
end $$;

-- ---------- RPC: stamp_square ----------
create or replace function public.stamp_square(
  p_session uuid, p_card uuid, p_square int, p_code text
) returns public.stamps language plpgsql security definer as $$
declare
  me   public.players;
  card public.cards;
  tgt  public.players;
  sess public.sessions;
  pid  uuid;
  st   public.stamps;
begin
  select * into sess from public.sessions where id = p_session;
  if sess.status <> 'playing' then raise exception 'GAME_NOT_LIVE'; end if;

  select * into me from public.players
   where session_id = p_session and auth_user_id = auth.uid();
  if me.id is null then raise exception 'NOT_A_PLAYER'; end if;

  select * into card from public.cards
   where id = p_card and player_id = me.id and session_id = p_session;
  if card.id is null then raise exception 'BAD_CARD'; end if;

  if p_square < 0 or p_square > 15 then raise exception 'BAD_SQUARE'; end if;
  pid := card.prompt_ids[p_square + 1];

  if exists (select 1 from public.stamps
             where card_id = card.id and square_index = p_square)
  then raise exception 'ALREADY_STAMPED'; end if;

  -- cannot stamp your own card square with your own code
  if upper(trim(p_code)) = me.player_code then raise exception 'NO_SELF_STAMP'; end if;

  -- duplicate pair rule: same two players can't stamp again in this session
  select * into tgt from public.players
   where session_id = p_session and player_code = upper(trim(p_code));

  if tgt.id is not null and exists (
    select 1 from public.stamps
    where session_id = p_session
      and ((stamper_player_id = me.id and stamped_player_id = tgt.id)
        or (stamper_player_id = tgt.id and stamped_player_id = me.id))
  ) then raise exception 'PAIR_ALREADY_STAMPED'; end if;

  insert into public.stamps
    (session_id, card_id, stamper_player_id, prompt_id, square_index,
     stamped_player_code, stamped_player_id, approved)
  values
    (p_session, card.id, me.id, pid, p_square, upper(trim(p_code)),
     tgt.id, not sess.require_host_approval)
  returning * into st;

  -- blackout detection: all 16 squares stamped & approved
  if st.approved and (
    select count(*) from public.stamps
    where card_id = card.id and approved
  ) = 16 then
    update public.players set blackout_at = now() where id = me.id;
    update public.sessions set status = 'finished', finished_at = coalesce(finished_at, now())
    where id = p_session;
  end if;

  return st;
end $$;

-- ---------- RPC: get_prompt_rankings (host/TV only) ----------
create or replace function public.get_prompt_rankings(p_session uuid)
returns table (prompt_id uuid, prompt_text text, stamped_player_code text, times_used bigint)
language sql stable security definer as $$
  select s.prompt_id, pr.text, s.stamped_player_code, count(*) as times_used
  from public.stamps s
  join public.prompts pr on pr.id = s.prompt_id
  where s.session_id = p_session and s.approved
  group by s.prompt_id, pr.text, s.stamped_player_code
  order by s.prompt_id, times_used desc;
$$;

-- ---------- RPC: leaderboard ----------
create or replace function public.get_leaderboard(p_session uuid)
returns table (player_code text, name text, stamps bigint, blackout_at timestamptz)
language sql stable security definer as $$
  select p.player_code, p.name,
         count(s.id) as stamps,
         p.blackout_at
  from public.players p
  left join public.cards c on c.player_id = p.id
  left join public.stamps s on s.card_id = c.id and s.approved
  where p.session_id = p_session
  group by p.id
  order by stamps desc, p.joined_at asc;
$$;

-- ---------- RPC: host controls ----------
create or replace function public.set_session_status(p_session uuid, p_status text)
returns void language plpgsql security definer as $$
begin
  if not exists (select 1 from public.sessions where id = p_session and host_id = auth.uid())
  then raise exception 'NOT_HOST'; end if;
  update public.sessions set status = p_status,
    started_at  = case when p_status = 'playing' then coalesce(started_at, now()) else started_at end,
    finished_at = case when p_status = 'finished' then now() else finished_at end
  where id = p_session;
end $$;

create or replace function public.add_prompt(p_text text, p_category text default 'general')
returns public.prompts language plpgsql security definer as $$
declare pr public.prompts;
begin
  insert into public.prompts(text, category) values (trim(p_text), p_category)
  returning * into pr;
  return pr;
end $$;

create or replace function public.delete_prompt(p_id uuid)
returns void language sql security definer as $$
  delete from public.prompts where id = p_id;
$$;

-- ---------- RPC: host approval toggle ----------
create or replace function public.set_stamp_approval(p_stamp uuid, p_approve boolean)
returns void language plpgsql security definer as $$
declare
  st public.stamps;
begin
  select * into st from public.stamps where id = p_stamp;
  if st.id is null then raise exception 'NOT_FOUND'; end if;
  if not exists (select 1 from public.sessions
                 where id = st.session_id and host_id = auth.uid())
  then raise exception 'NOT_HOST'; end if;

  update public.stamps set approved = p_approve where id = p_stamp;

  -- re-run blackout check for that card
  if (
    select count(*) from public.stamps
    where card_id = st.card_id and approved
  ) = 16 then
    update public.players set blackout_at = now() where id = st.stamper_player_id;
    update public.sessions
       set status = 'finished', finished_at = coalesce(finished_at, now())
     where id = st.session_id;
  else
    update public.players set blackout_at = null where id = st.stamper_player_id and blackout_at is not null;
  end if;
end $$;

-- ---------- cleanup for free tier ----------
create or replace function public.delete_old_sessions()
returns int language plpgsql security definer as $$
declare n int;
begin
  with del as (
    delete from public.sessions
    where created_at < now() - interval '14 days'
    returning id
  ) select count(*) into n from del;
  return n;
end $$;

-- ---------- Row Level Security ----------
alter table public.sessions enable row level security;
alter table public.players  enable row level security;
alter table public.cards    enable row level security;
alter table public.stamps   enable row level security;
alter table public.prompts  enable row level security;

create policy "prompts readable" on public.prompts for select using (true);

create policy "sessions visible" on public.sessions for select using (true);
create policy "anon creates session" on public.sessions for insert with check (auth.uid() = host_id);
create policy "host updates own session" on public.sessions for update using (auth.uid() = host_id);

-- ---------- HOST APPROVAL QUEUE ----------
-- Pending stamps are invisible to players (approved=false) until the host approves.
create policy "host sees all session stamps" on public.stamps
  for select using (
    exists (select 1 from public.sessions s
            where s.id = stamps.session_id and s.host_id = auth.uid())
  );

create policy "players visible in session" on public.players for select using (true);
-- player inserts/updates happen via SECURITY DEFINER RPCs only → no insert/update policies

create policy "own card visible" on public.cards
  for select using (
    exists (select 1 from public.players p
            where p.id = cards.player_id and p.auth_user_id = auth.uid())
  );

create policy "own stamps visible" on public.stamps
  for select using (
    exists (select 1 from public.players p
            where p.id = stamps.stamper_player_id and p.auth_user_id = auth.uid())
  );
-- stamp inserts happen only via stamp_square (SECURITY DEFINER)

-- ---------- Realtime publication ----------
alter publication supabase_realtime add table public.stamps;
alter publication supabase_realtime add table public.sessions;
alter publication supabase_realtime add table public.players;
