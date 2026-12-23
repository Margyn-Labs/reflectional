/**
 * api/_lib/mcpTools.js
 * What Claude can do with Margyn beyond the books questions (2026-11-28): the
 * Pulse Score and its history, the 13-week forecast, Margyn's flags, a whole
 * month in one call for reports and decks, what's waiting for approval, the
 * WhatsApp reminders' health, and actions.
 *
 * Actions use the exact pipeline WhatsApp uses (_lib/marginActions.js):
 * propose_action checks the request and stores it as a pending action;
 * nothing happens until confirm_action is called with that id after the
 * person says yes. A pending action runs once (its status moves on), within
 * 30 minutes, only for the person who proposed it, and only if their role can
 * act (approve or edit, the same rule as WhatsApp).
 *
 * Claude makes the files itself (PowerPoint, Excel, Word, PDF, charts); the
 * PROMPTS below are ready-made report starters that tell it which figures to
 * pull and what to build.
 *
 * CommonJS, zero-npm.
 */

const PERIOD_DESC = 'A month "2026-10" (default: last month).';

const TOOLS = [
  {
    name: 'about_business',
    title: 'About this business',
    description: 'Which business this is, which books system it uses (Tally, Zoho Books or Odoo), who is asking and what their role lets them see and do. Call once at the start of a report, deck or anything with a title page.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'pulse_score',
    title: 'Pulse Score and vitals',
    description: 'Margyn\'s Pulse Score (0-100, the business\'s financial health; not a credit score) and its six vitals (cash, receivables, payables, GST, net margin, runway) from the latest reading, Margyn\'s latest written briefing, and a month-by-month history (the last reading of each month: Pulse Score, cash, revenue, profit, receivables, receivables over 90 days, payables due soon, GST payable) for trend charts. Use for "what is my Pulse Score", "how has my health moved", and any report or deck.',
    input_schema: { type: 'object', properties: { months: { type: 'integer', description: 'Months of history (default 6, max 24).' } }, additionalProperties: false }
  },
  {
    name: 'cash_forecast',
    title: '13-week cash forecast',
    description: 'Margyn\'s 13-week cash forecast, learned from how money has actually moved in these books (each customer pays the way they have before, suppliers at the recent pace): cash today, in 1, 4 and 13 weeks with ranges, the lowest week, week by week money in and out, and how close past forecasts came. Same forecast as the app\'s Cash page. Use for "will we run short", "cash next month", and cash slides.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'margyn_flags',
    title: 'Margyn\'s flags',
    description: 'What Margyn\'s nightly checks flagged recently, each marked Verified (two sources agree) or Signal (one source, unconfirmed).',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'month_report_pack',
    title: 'A whole month, for a report',
    description: 'Everything for a monthly report, board pack, MIS or investor update in one call: the month\'s totals, the month before and the same month last year to compare, the year so far, month-by-month sales/profit, top customers, biggest expenses by ledger, the cash flow statement, who owes and whom the business owes (with ageing), cash and loans, what needs attention, and the Pulse Score with history. Parts the person\'s role can\'t see come back as an error inside the pack. Use this first for any report, deck or spreadsheet, then the other tools for detail.',
    input_schema: { type: 'object', properties: { month: { type: 'string', description: PERIOD_DESC } }, additionalProperties: false }
  },
  {
    name: 'reminders_health',
    title: 'WhatsApp reminders health',
    description: 'How Margyn\'s WhatsApp payment reminders and updates have gone over the last weeks: sent, delivered, failed (and why, in plain words), customers who paid after a reminder and the rupees recovered, and whether daily updates are on.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false }
  },
  // Read side of the action layer, straight from marginActions (WhatsApp and the app use the same).
  ...require('./marginActions').TOOLS.filter((t) => t.name !== 'propose_action').map((t) => ({ ...t, title: t.name.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) })),
  {
    name: 'propose_action',
    title: 'Prepare an action',
    description: 'Prepare one change the person asked for: approve or reject an imported invoice/bill (approve_suggestion / reject_suggestion), approve or dismiss a reconciliation proposal (approve_agent_action / dismiss_agent_action), pause or resume payment reminders or change their settings (pause_chase_agent / resume_chase_agent / update_chase_agent_config, payload e.g. {cadence_days, tone}), mark a Margyn ledger item paid (mark_ledger_item_paid, target_kind), add something owed (create_ledger_item, target_kind + payload {party, amount, due_date}), stop chasing or mark a chased customer paid (stop_chasing_party / mark_chase_target_paid), or send one WhatsApp payment reminder to a customer from any books system (send_one_off_chase, payload {party}). Use the list_* tools first to find the exact row and its id; never guess an id. This changes NOTHING: it returns action_id and exactly what will happen. Show that to the person word for word and ask them to confirm. Only after a clear yes, call confirm_action. Changes to Tally, Zoho Books or Odoo entries themselves are made in those systems, not here.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['approve_suggestion', 'reject_suggestion', 'approve_agent_action', 'dismiss_agent_action', 'pause_chase_agent', 'resume_chase_agent', 'update_chase_agent_config', 'mark_ledger_item_paid', 'create_ledger_item', 'stop_chasing_party', 'mark_chase_target_paid', 'send_one_off_chase'] },
        target_id: { type: 'string', description: 'The row id from a list_* tool. For send_one_off_chase the customer name in payload.party is enough.' },
        target_kind: { type: 'string', enum: ['receivable', 'payable'] },
        payload: { type: 'object' },
        human_summary: { type: 'string', description: 'One plain sentence of exactly what will happen.' }
      },
      required: ['type', 'human_summary'],
      additionalProperties: false
    },
    // Writes a waiting action that does nothing until confirm_action, so not read-only, not destructive.
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'confirm_action',
    title: 'Do the prepared action',
    description: 'Carry out an action prepared with propose_action, by its action_id. ONLY call this after the person has seen what will happen and clearly said yes in this conversation. It can send a WhatsApp message to a customer or change records in Margyn. Runs once; expires 30 minutes after it was prepared.',
    input_schema: { type: 'object', properties: { action_id: { type: 'string' } }, required: ['action_id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  },
  {
    name: 'cancel_action',
    title: 'Cancel the prepared action',
    description: 'Drop an action prepared with propose_action when the person says no or changes their mind.',
    input_schema: { type: 'object', properties: { action_id: { type: 'string' } }, required: ['action_id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
  }
];

const NAMES = new Set(TOOLS.map((t) => t.name));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PENDING_MIN = 30;
const NO_ACCESS = { error: 'Your access to this account doesn\'t include that. The account owner can change it under Settings > People.' };

/* Same rules as the app and WhatsApp. perms null = the owner. */
function can(perms, need) {
  if (!Array.isArray(perms)) return true;
  const has = (p) => perms.includes(p);
  if (need === 'all') return has('view_cash') && has('view_receivables') && has('view_payables');
  if (need === 'act') return has('approve') || has('edit');
  if (need === 'money') return has('view_receivables') || has('view_payables');
  return has(need);
}
const NEED = {
  about_business: null, pulse_score: 'all', cash_forecast: 'view_cash', margyn_flags: 'all', month_report_pack: null,
  reminders_health: 'view_receivables', list_pending_import_suggestions: 'money', list_pending_agent_actions: 'money',
  list_open_ledger_items: 'money', list_chase_targets: 'view_receivables', get_chase_agent_config: 'view_receivables',
  propose_action: 'act', confirm_action: 'act', cancel_action: 'act'
};

/* ---------- dates ---------- */
function istMonth(ms) { return new Date(ms + 5.5 * 3600000).toISOString().slice(0, 7); }
function shiftMonth(m, by) {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + by, 1));
  return d.toISOString().slice(0, 7);
}
function fyLabel(m) { const [y, mo] = m.split('-').map(Number); const s = mo >= 4 ? y : y - 1; return 'FY' + String(s).slice(2) + '-' + String(s + 1).slice(2); }

/* ---------- tools ---------- */

async function aboutBusiness(who, d) {
  const [prof, books, mem] = await Promise.all([
    d.selectRows('profiles', `select=company_name&id=eq.${who.accountId}&limit=1`).then((r) => r[0] || {}).catch(() => ({})),
    d.connectedBooks(who.accountId).catch(() => []),
    who.authId !== who.accountId
      ? d.selectRows('account_members', `select=name,role&account_id=eq.${who.accountId}&user_id=eq.${who.authId}&status=eq.active&limit=1`).then((r) => r[0] || null).catch(() => null)
      : Promise.resolve(null)
  ]);
  const NAME = { tally: 'Tally', zoho: 'Zoho Books', odoo: 'Odoo' };
  const p = who.perms;
  return {
    business: prof.company_name || null,
    books: (books || []).map((s) => NAME[s] || s),
    today: new Date(d.now() + 5.5 * 3600000).toISOString().slice(0, 10),
    financial_year: fyLabel(istMonth(d.now())),
    you: mem ? { name: mem.name || null, role: mem.role } : { role: 'owner' },
    you_can_see: p ? ['view_cash', 'view_receivables', 'view_payables', 'view_gst'].filter((x) => p.includes(x)).map((x) => x.replace('view_', '')) : ['everything'],
    you_can_act: can(p, 'act'),
    note: 'Amounts are in rupees. Write them the Indian way in anything you make (₹1,24,500; ₹12.4 L; ₹1.3 Cr).'
  };
}

async function pulseScore(input, who, d) {
  const months = Math.max(1, Math.min(24, parseInt(input && input.months, 10) || 6));
  const since = new Date(Date.parse(shiftMonth(istMonth(d.now()), -(months - 1)) + '-01T00:00:00+05:30')).toISOString();
  const cols = 'created_at,pulse_score,vitals,source,cash,revenue,net_profit,burn,gst_payable,gst_leak,recv_total,recv_90,pay_soon,confidence,briefing,briefing_generated_at';
  const [latestRows, hist] = await Promise.all([
    d.selectRows('snapshots', `select=${cols}&user_id=eq.${who.accountId}&order=created_at.desc&limit=1`).catch(() => []),
    d.selectRows('snapshots', `select=created_at,pulse_score,cash,revenue,net_profit,recv_total,recv_90,pay_soon,gst_payable&user_id=eq.${who.accountId}&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=2000`).catch(() => [])
  ]);
  const s = latestRows[0];
  if (!s) return { note: 'No Pulse Score yet: Margyn hasn\'t taken a reading for this business. Open the app once after the books sync.' };
  const byMonth = {};
  for (const r of hist) { const m = istMonth(Date.parse(r.created_at)); if (!byMonth[m]) byMonth[m] = r; }   // newest first: the month's last reading
  return {
    as_of: s.created_at,
    pulse_score: s.pulse_score,
    vitals: s.vitals || null,
    figures: { cash: s.cash, monthly_revenue: s.revenue, net_profit: s.net_profit, monthly_burn: s.burn, gst_payable: s.gst_payable, gst_leakage: s.gst_leak, receivables: s.recv_total, receivables_over_90_days: s.recv_90, payables_due_soon: s.pay_soon },
    source: s.source || null,
    briefing: s.briefing ? { text: s.briefing, written_at: s.briefing_generated_at || null } : null,
    history: Object.keys(byMonth).sort().map((m) => {
      const r = byMonth[m];
      return { month: m, pulse_score: r.pulse_score, cash: r.cash, revenue: r.revenue, net_profit: r.net_profit, receivables: r.recv_total, receivables_over_90_days: r.recv_90, payables_due_soon: r.pay_soon, gst_payable: r.gst_payable };
    }),
    note: 'Pulse Score is operating health, never a credit score. History is the last reading of each month; a month with no reading is missing, not zero. Amounts are plain rupees.'
  };
}

async function cashForecast(who, d) {
  const { ctx } = await d.booksTools.contextFor(who.accountId);
  if (!ctx) return { note: 'No books are connected, so there is no forecast yet.' };
  const fc = await d.booksTools.forecastFor(ctx, who.accountId);
  return fc ? require('./figureCheck').label('cash_and_loans', {}, fc, ctx) : { note: 'Not enough history in the books yet to forecast cash.' };
}

async function flags(who, d) {
  const rows = await d.selectRows('findings', `select=tier,summary,vital,generated_at&user_id=eq.${who.accountId}&order=generated_at.desc&limit=12`).catch(() => []);
  if (!rows.length) return { findings: [], note: 'Nothing flagged recently.' };
  return { findings: rows.map((f) => ({ tier: f.tier === 'verified' ? 'Verified: two sources agree' : 'Signal: one source, unconfirmed', about: f.vital || null, summary: f.summary || null, when: f.generated_at || null })) };
}

async function monthPack(input, who, d) {
  const want = String((input && input.month) || '');
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(want) ? want : shiftMonth(istMonth(d.now()), -1);
  const prev = shiftMonth(month, -1), lastYear = shiftMonth(month, -12);
  const run = (name, args) => d.booksTools.exec(name, args, who.accountId, who.perms);
  const parts = {
    this_month: run('books_summary', { period: month }),
    month_before: run('books_summary', { period: prev }),
    same_month_last_year: run('books_summary', { period: lastYear }),
    year_so_far: run('books_summary', { period: 'this_fy' }),
    top_customers: run('books_breakdown', { measure: 'sales', by: 'customer', period: month, top: 10 }),
    biggest_expenses: run('books_breakdown', { measure: 'expenses', by: 'ledger', period: month, top: 12 }),
    cash_flow: run('cash_flow_statement', { period: month }),
    customers_owe: run('money_owed', { direction: 'receivable', top: 10 }),
    you_owe: run('money_owed', { direction: 'payable', top: 10 }),
    cash_and_loans: run('cash_and_loans', {}),
    needs_attention: run('what_needs_attention', { top: 6 }),
    pulse: can(who.perms, 'all') ? pulseScore({ months: 12 }, who, d) : Promise.resolve(NO_ACCESS)
  };
  const keys = Object.keys(parts);
  const vals = await Promise.all(keys.map((k) => parts[k].catch(() => ({ error: 'Couldn\'t read this part just now.' }))));
  const out = { month, month_before: prev, same_month_last_year: lastYear };
  keys.forEach((k, i) => { out[k] = vals[i]; });
  out.note = 'Totals for ' + month + ' with comparisons. Money owed, cash and attention are as of today, not month-end. Say so on any slide that shows them.';
  return out;
}

async function remindersHealth(who, d) {
  return d.channelHealthForAccount(who.accountId);
}

/* ---------- actions ---------- */

function claudeTag(who) { return 'claude:' + who.authId; }

async function propose(input, who, d) {
  const p = Object.assign({}, input || {});
  const v = await d.marginActions.validateProposal(p, who.accountId, { channel: 'web' });
  if (!v.ok) return { prepared: false, message: v.message };
  const q = v.proposal;
  const row = await d.marginActions.createPendingAction({
    userId: who.accountId, fromPhone: claudeTag(who), type: q.type, targetId: q.target_id, targetKind: q.target_kind || p.target_kind,
    payload: q.payload || p.payload || {}, humanSummary: q.human_summary || p.human_summary
  });
  return {
    prepared: true,
    action_id: row.id,
    will_do: q.human_summary || p.human_summary,
    next: 'Nothing has happened yet. Show the person will_do word for word and ask them to confirm. Only after a clear yes, call confirm_action with this action_id; on a no, call cancel_action. It expires in ' + PENDING_MIN + ' minutes.'
  };
}

async function pendingFor(input, who, d) {
  const id = String((input && input.action_id) || '');
  if (!UUID_RE.test(id)) return null;
  const since = new Date(d.now() - PENDING_MIN * 60000).toISOString();
  const rows = await d.selectRows('whatsapp_pending_actions',
    `select=*&id=eq.${id}&user_id=eq.${who.accountId}&from_phone=eq.${encodeURIComponent(claudeTag(who))}&status=eq.pending&created_at=gte.${encodeURIComponent(since)}&limit=1`).catch(() => []);
  return rows[0] || null;
}

async function confirm(input, who, d) {
  const row = await pendingFor(input, who, d);
  if (!row) return { done: false, message: 'That action isn\'t waiting any more: it was already done or cancelled, or it\'s over 30 minutes old. Prepare it again with propose_action.' };
  const actor = { id: who.authId, name: who.name || null, channel: 'claude' };
  const r = await d.marginActions.resolvePendingAction(row, true, actor);
  if (r.ok && r.executed) return { done: true, message: r.reply || ('Done: ' + row.human_summary) };
  return { done: false, message: r.userMessage || 'That didn\'t go through, so nothing changed. Try again, or do it from the Margyn app.' };
}

async function cancel(input, who, d) {
  const row = await pendingFor(input, who, d);
  if (!row) return { cancelled: false, message: 'Nothing to cancel: it was already done, cancelled or expired.' };
  await d.marginActions.resolvePendingAction(row, false);
  return { cancelled: true, message: 'Cancelled. Nothing was changed.' };
}

/** Run one of these tools for the business on the key. Never throws. */
async function exec(name, input, who, d) {
  if (!NAMES.has(name)) return { error: 'Unknown tool ' + name };
  const need = NEED[name];
  if (need && !can(who.perms, need)) return need === 'act' ? { error: 'Your role can see but not change things in this business. The account owner can change it under Settings > People.' } : NO_ACCESS;
  try {
    if (name === 'about_business') return await aboutBusiness(who, d);
    if (name === 'pulse_score') return await pulseScore(input, who, d);
    if (name === 'cash_forecast') return await cashForecast(who, d);
    if (name === 'margyn_flags') return await flags(who, d);
    if (name === 'month_report_pack') return await monthPack(input, who, d);
    if (name === 'reminders_health') return await remindersHealth(who, d);
    if (name === 'propose_action') return await propose(input, who, d);
    if (name === 'confirm_action') return await confirm(input, who, d);
    if (name === 'cancel_action') return await cancel(input, who, d);
    return await d.marginActions.execReadTool(name, input || {}, who.accountId);
  } catch (e) {
    console.error('[mcpTools] ' + name + ' failed:', e.message);
    return { error: 'That didn\'t work just now. Try again in a moment.' };
  }
}

/* ---------- report starters (MCP prompts) ---------- */

const MONTH_ARG = { name: 'month', description: 'Which month, e.g. 2026-10. Leave empty for last month.', required: false };
const RULES = 'Use only Margyn\'s figures; never invent or round away numbers. Rupees the Indian way (₹12.4 L, ₹1.3 Cr). Say which period each figure covers, and say plainly where data is missing or stale. Keep it plain: the reader is a business owner, not an accountant.';
const PROMPTS = [
  {
    name: 'board_pack', title: 'Monthly board pack (PowerPoint)',
    description: 'A 10-12 slide deck for the month: headline, sales and profit, cash, who owes, costs, Pulse Score, what needs attention, next steps.',
    arguments: [MONTH_ARG],
    text: (a) => `Build a monthly board pack as a PowerPoint (.pptx) for ${a.month || 'last month'}.
1. Call about_business, then month_report_pack${a.month ? ` with month "${a.month}"` : ''}. Use cash_forecast and products for extra detail.
2. Slides: title (business name, month); the month in one line + 3-4 headline numbers; sales and gross profit vs month before and same month last year (chart); month-by-month sales and profit this year (chart); top customers; biggest costs; cash flow (where cash came from and went); cash, overdraft and the 13-week forecast (chart); who owes us and ageing; what we owe suppliers; Pulse Score trend (chart); what needs attention; 3 decisions or next steps.
3. Clean layout, one message per slide, the headline as each slide title.
${RULES}`
  },
  {
    name: 'mis_report', title: 'Monthly MIS (Excel)',
    description: 'A workbook with a summary sheet and one sheet each for P&L by month, sales by customer, expenses by ledger, receivables ageing, payables ageing and cash flow.',
    arguments: [MONTH_ARG],
    text: (a) => `Build a monthly MIS workbook (.xlsx) for ${a.month || 'last month'}.
1. Call about_business and month_report_pack${a.month ? ` with month "${a.month}"` : ''}. Then books_breakdown for: sales by month this_fy; expenses by month this_fy; sales by customer for the month (top 50); expenses by ledger for the month (top 50). Then money_owed receivable and payable (top 50).
2. Sheets: Summary (key figures, vs month before and last year, with % change formulas); P&L by month; Customers; Expenses; Receivables ageing; Payables ageing; Cash flow. Add a chart on Summary.
3. Real numbers in cells (not text), Indian number format, frozen header rows.
${RULES}`
  },
  {
    name: 'investor_update', title: 'Investor or bank update',
    description: 'A short monthly update: highlights, numbers, cash and runway, risks, asks.',
    arguments: [MONTH_ARG, { name: 'reader', description: 'Who it is for, e.g. "investors" or "our bank".', required: false }],
    text: (a) => `Write a monthly update for ${a.reader || 'investors'} covering ${a.month || 'last month'}, as a Word document (.docx).
1. Call about_business, month_report_pack${a.month ? ` with month "${a.month}"` : ''}, cash_forecast and borrowing_history.
2. Sections: headline (2 lines); key numbers table (sales, gross profit, net profit, cash, borrowings, receivables, vs last month and last year); what went well; what didn't; cash and the next 13 weeks; risks; asks.
3. One page if possible. Confident, factual tone.
${RULES}`
  },
  {
    name: 'cash_review', title: 'Cash review',
    description: 'Where cash went, why it differs from profit, and the next 13 weeks, with what to do about it.',
    arguments: [MONTH_ARG],
    text: (a) => `Do a cash review for ${a.month || 'last month'} and present it as a short PowerPoint (.pptx), 5-7 slides.
1. Call cash_flow_statement for the month and for this_fy, cash_and_loans, borrowing_history, cash_forecast, money_owed (receivable and payable).
2. Cover: cash at the start and end; where it came from and went (owner view, as a waterfall chart); why cash differs from profit (accountant view); overdraft and loans and what they cost; the 13-week forecast and its lowest week; 3 actions that would free the most cash (e.g. which customers to collect from, and how much 10 days faster collection frees).
${RULES}`
  },
  {
    name: 'collections_plan', title: 'Collections plan',
    description: 'Who to chase first and for how much, as a spreadsheet, with an offer to send the WhatsApp reminders.',
    arguments: [],
    text: () => `Build a collections plan.
1. Call money_owed (receivable, top 50), list_chase_targets and reminders_health.
2. Make an Excel sheet (.xlsx): customer, total owed, overdue, oldest bill and days late, how long they usually take to pay, already being chased?, suggested next step. Order by what to chase first (overdue amount and lateness against their habit).
3. Summarise the top 5 in chat with the total that could come in.
4. Offer to send WhatsApp payment reminders to the top customers. For each one the person agrees to, use propose_action (send_one_off_chase with payload {party}), show exactly what will be sent, and only call confirm_action after they say yes to that one.
${RULES}`
  },
  {
    name: 'accountant_cleanup', title: 'Books cleanup list for my accountant',
    description: 'What is wrong in the books and how to fix it, as a document or email to the accountant.',
    arguments: [],
    text: () => `Prepare a books cleanup list for the accountant.
1. Call about_business and books_health_check, then find_entries for any item that needs examples.
2. Write it as a Word document (.docx) addressed to the accountant: a short intro, then a numbered list ordered by amount and urgency, each with what is wrong, the amount, since when, and exactly what to change in the books. End with what Margyn will recheck after they fix it.
3. Also give a short email in chat the owner can send with it.
${RULES}`
  },
  {
    name: 'product_margins', title: 'Product margin analysis (Excel)',
    description: 'Every product\'s sales, cost and margin, best and worst, what sells below cost.',
    arguments: [{ name: 'period', description: 'e.g. this_fy (default), last_quarter, 2026-10.', required: false }],
    text: (a) => `Build a product margin analysis (.xlsx) for ${a.period || 'this_fy'}.
1. Call products with sort sales, margin_pct, lowest_margin_pct and below_cost (top 50 each${a.period ? `, period "${a.period}"` : ''}), and books_breakdown measure margin by customer.
2. Sheets: All products (sales, quantity, average price, average cost, margin ₹, margin %); Best margins; Worst margins and below cost; Margin by customer; a chart of the top 15 by margin ₹.
3. In chat: the 3 products to look at first and why.
${RULES}`
  }
];

function promptList() {
  return PROMPTS.map((p) => ({ name: p.name, title: p.title, description: p.description, arguments: p.arguments }));
}
function promptGet(name, args) {
  const p = PROMPTS.find((x) => x.name === name);
  if (!p) return null;
  const a = {};
  for (const k of Object.keys(args || {})) a[k] = String(args[k]).replace(/[^\w\s\-.,]/g, '').slice(0, 40);
  return { description: p.description, messages: [{ role: 'user', content: { type: 'text', text: p.text(a) } }] };
}

module.exports = { TOOLS, NAMES, exec, can, promptList, promptGet, PROMPTS };
