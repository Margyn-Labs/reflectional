# Margyn in Claude (MCP connector) — 28 Nov 2026

**Status:** built + tested locally (79/79 connector checks; chat, books, team, WhatsApp, reminder tests still pass). NOT shipped.

## What it is
Claude (claude.ai, Claude Desktop, Claude Code) adds Margyn as a connector at
`https://www.margynlabs.com/mcp`. The owner (or a team member) signs in once on Margyn's
own Allow page. After that Claude can use 26 tools and 7 report starters.

**Data (read):**
- The 12 books tools the panel, voice and WhatsApp use (`api/_lib/booksTools.js`).
- `about_business`: business name, books system, who is asking, what they can see and do.
- `pulse_score`: latest Pulse Score + vitals + briefing, and month-by-month history for charts.
- `cash_forecast`: the 13-week forecast (same as the Cash page).
- `margyn_flags`: recent Verified/Signal flags.
- `month_report_pack`: a whole month in one call (vs month before, same month last year,
  year so far, top customers, costs, cash flow, owed both ways, cash, attention, Pulse).
- `reminders_health`: WhatsApp reminders sent/delivered/failed, ₹ recovered.
- The 5 list tools from `marginActions.js` (imports waiting, reconciliation queue,
  Margyn ledger items, chase targets, chase settings).

**Files Claude makes itself:** PowerPoint, Excel, Word, PDF, charts. Margyn supplies the figures.
Report starters (MCP prompts, in Claude's "+" menu under Margyn): board pack (PPT),
MIS (Excel), investor/bank update (Word), cash review (PPT), collections plan (Excel +
offer to send reminders), accountant cleanup list (Word + email), product margins (Excel).

**Actions:** `propose_action` → shows exactly what will happen → `confirm_action` only after
the person says yes (or `cancel_action`). Same pipeline as WhatsApp (`marginActions.js`):
stored in `whatsapp_pending_actions` (from_phone = `claude:<person id>`), runs once,
expires in 30 minutes, only the person who prepared it can confirm, role must have
approve or edit. Covers: remind a customer on WhatsApp, approve/reject imports,
approve/dismiss reconciliation proposals, pause/resume/configure reminders,
mark Margyn ledger items paid, add something owed, stop chasing / mark chased paid.
Tally/Zoho/Odoo entries themselves are not changed (same as the app today).

**Access:** team permissions on every call; removed from team = stops within a minute.
Keys: only sha256 hashes in `mcp_tokens`; access 24 h, refresh 90 days, rotated.
Remove a connection on `margynlabs.com/connect-claude.html`.
Still 12 Vercel functions (routed through `api/ask-margyn.js`).

## Files
| File | What |
|---|---|
| `api/_lib/mcpServer.js` | MCP (JSON-RPC over HTTP) + sign-in (OAuth 2.1, PKCE, client registration) |
| `api/_lib/mcpTools.js` | the extra tools, actions and report starters |
| `api/_lib/booksTools.js` | exports `forecastFor` (one word) |
| `api/_lib/marginActions.js` | audit notes say "via Claude" when confirmed in Claude |
| `api/ask-margyn.js` | 2 lines: hands MCP/sign-in actions to mcpServer first |
| `vercel.json` | `/mcp`, `/.well-known/oauth-*`, `/oauth/register`, `/oauth/token`, `/oauth/authorize` |
| `connect-claude.html` | Sign in → Allow / Cancel; list of connections with Remove |
| `2026-11-28-claude-connector.sql` | the `mcp_tokens` table (server-only, RLS on, no policies) |
| `app/js/24-whats-new.js` | What's new entry |
| `api/_lib/__tests__/mcpServer.test.js` | the whole flow end to end (79 checks) |

## Deploy steps (Varad)
1. Supabase → SQL Editor → paste `2026-11-28-claude-connector.sql` → Run. ✅ "Success. No rows returned".
2. Supabase → Authentication → URL Configuration → Redirect URLs → Add
   `https://www.margynlabs.com/connect-claude.html**` → Save. (Only for "Continue with Google".)
3. Merge the PR (Claude does this).
4. Test in claude.ai → Settings → Connectors → Add custom connector → Name `Margyn`,
   URL `https://www.margynlabs.com/mcp` → Add → Connect → sign in → Allow. Then:
   - "What were my sales last month?" ✅ answer matches the app.
   - "+" → Margyn → Monthly board pack ✅ a .pptx with your figures.
   - "Remind <a customer> about their payment" ✅ Claude shows the message and waits for your yes.

## Known limits / later
- Audit log `channel` column only stores app/voice/import, so Claude actions show as "app"
  (the note says "via Claude"). Widen the trigger if it matters.
- No per-key rate limit yet.
- A "Connect to Claude" button inside the app; listing in Anthropic's connector directory.
