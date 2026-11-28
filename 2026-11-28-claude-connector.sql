-- Margyn — Claude connector (MCP): sign-ins that let Claude read a business's books
-- 2026-11-28
--
-- Additive only. Safe to re-run. Run once in the Supabase SQL Editor.
--
-- One row per "Allow Claude" a person clicked on margynlabs.com/connect-claude.html.
-- Only hashes of the keys are kept (sha256), never the keys themselves.
-- auth_id = the person who signed in; account_id = the business Claude may read
-- (the same as auth_id for an owner, the owner's id for a team member).
-- Read and written only by the server (service role): no row rules let the browser in.
-- Until this runs, adding Margyn in Claude fails at the last step; nothing else is affected.

create table if not exists public.mcp_tokens (
  id                 uuid primary key default gen_random_uuid(),
  auth_id            uuid not null references auth.users(id) on delete cascade,
  account_id         uuid not null,
  client_name        text,
  access_hash        text not null unique,
  refresh_hash       text unique,
  code_hash          text unique,          -- the one-time sign-in code it came from: a code can't be used twice
  access_expires_at  timestamptz not null,
  refresh_expires_at timestamptz,
  created_at         timestamptz not null default now(),
  last_used_at       timestamptz,
  calls              integer not null default 0,
  revoked_at         timestamptz
);

create index if not exists mcp_tokens_auth_idx on public.mcp_tokens (auth_id) where revoked_at is null;
create index if not exists mcp_tokens_account_idx on public.mcp_tokens (account_id) where revoked_at is null;

alter table public.mcp_tokens enable row level security;
-- No policies on purpose: only the server's service role reads or writes this table.

-- Check (should return 0 rows, no error):
-- select id from public.mcp_tokens limit 1;
