-- Margyn — how Margyn understood each WhatsApp message (the AI and the word rules side by side),
-- and what people asked for that Margyn can't do yet.
-- 2026-12-06 (api/_lib/reader.js, api/_lib/settingsTools.js, PLAN-FREEFORM-MARGYN-2026-12-06.md)
--
-- Additive only. Safe to re-run. Run once in the Supabase SQL Editor.
-- Until this runs, nothing breaks: Margyn still understands and replies, the reads just aren't kept
-- and the Ops Console section says "Not storing yet".
--
-- Who can read it: the server only (row level security on, no policies). The message text is kept
-- so real messages can become the nightly test bank; the Ops Console shows counts and labels only.

create table if not exists public.reader_log (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  user_id     uuid,                       -- the account (profiles.id)
  surface     text,                       -- whatsapp | chase | chat | panel | voice | claude_connector
  mode        text,                       -- live | shadow | off | cant_do
  kind        text not null default 'read', -- read | cant_do
  message     text,                       -- the message (read) or Margyn's generic line (cant_do)
  rules_wish  text,                       -- what the word rules read, or null
  ai_wish     text,                       -- what the AI read, or null (off / down)
  ai_sure     numeric,
  ai_also     text,
  act         text,                       -- what Margyn did (with the AI)
  by          text,                       -- both | ai | rules | stop_wins | money_lock | disagree | unsure
  rules_act   text,                       -- what the rules alone would have done
  agreed      boolean,
  ai_ms       integer,
  context     jsonb,                      -- { pending, saved, member } flags only
  label       text                        -- filled in by hand when building the test bank: what it really meant
);

alter table public.reader_log enable row level security;

create index if not exists reader_log_created_idx on public.reader_log (created_at desc);
create index if not exists reader_log_user_idx on public.reader_log (user_id, created_at desc);
create index if not exists reader_log_kind_idx on public.reader_log (kind, created_at desc);

-- Check (should return 0 rows, no error):
-- select * from public.reader_log limit 1;
