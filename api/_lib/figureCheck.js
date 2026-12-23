/**
 * _lib/figureCheck.js
 *
 * After every sync, on every account: do Margyn's figures agree with the books? (23 Dec 2026)
 *
 * The books' side is worked out here from the synced rows alone: the ledgers' own closing balances, the group each
 * ledger sits under in Tally, and the entries' lines. It does not reuse the totals the pages, the chat or the updates
 * show, so a mistake in those can't hide itself. The two are compared to the rupee.
 *
 * A figure that does not agree is not shown as fact: chat, voice, WhatsApp and Claude are told it is still being
 * confirmed (booksTools), the WhatsApp updates leave it out (watchBrief), reminders wait (whatsapp.js) and the pages
 * carry a line saying so. The difference itself goes to the Ops page only, never to the customer.
 *
 * What this can't prove, because the synced rows don't hold a second source for it: the GST a return will show, the
 * forecast, and item margins. They are named in `not_provable`, so nobody reads a clean check as covering them.
 *
 * Pure except record / afterSync / forOps.
 */
const A = require('./tallyAnalytics');
const E = require('./booksEngine');
const CF = require('./cashFlowModel');

const num = (n) => { const x = Number(n); return Number.isFinite(x) ? x : 0; };
const r2 = (n) => Math.round(n * 100) / 100;
const k = A.nameKey;
/** Rounding only: a rupee, or a paisa for each entry added up. */
const slack = (entries) => Math.max(1, (entries || 0) * 0.01);

const LABEL = { cash: 'bank and cash', borrowed: 'loans and overdraft', receivables: 'what customers owe', payables: 'what you owe', sales: 'sales', profit: 'profit', cash_flow: 'money in and out' };
const NOT_PROVABLE = ['GST due (needs the filed return)', 'the cash forecast (an estimate)', 'item margins (need quantities and costs entered item by item)'];

const P_AND_L = /^(sales accounts?|purchase accounts?|(direct|indirect) (expenses?|incomes?)|(expenses?|income) \((direct|indirect)\))$/i;
const PNL_BUCKET = new Set(['sales', 'purchases', 'direct_expense', 'opex', 'direct_income', 'other_income']);

/** The balances' sign, read as the rest of Margyn reads it: + is a debit (money held, or owed to the business). */
function debitSign(ctx) {
  const bs = ((ctx.analytics || {}).quality || {}).balance_sign || {};
  const eff = bs.effective || (!bs.convention || bs.convention === 'unknown' ? 'opposite' : bs.convention);
  return eff === 'same' ? -1 : 1;
}

/**
 * Compare Margyn's figures with the books. ctx: booksTools.contextFor / booksEngine.prepare.
 * Returns { ok, held: [figure], checks: [{ key, figure, ok, margyn, books, diff, note }], books_notes, not_provable }.
 */
function check(ctx) {
  const checks = [], notes = [];
  /** holds: the figures a difference makes doubtful, when they aren't the one compared. */
  const add = (key, figure, margyn, books, tol, note, holds) => {
    const known = margyn != null && books != null && Number.isFinite(+margyn) && Number.isFinite(+books);
    const diff = known ? r2(margyn - books) : null;
    checks.push({ key, figure, ok: known ? Math.abs(diff) <= tol : null, margyn: known ? r2(margyn) : null, books: known ? r2(books) : null, diff, note, holds: holds || (figure ? [figure] : []) });
  };
  /** One comparison that throws is a comparison not made (ok: null). It never passes, and never stops the others. */
  const part = (key, figure, fn) => { try { fn(); } catch (e) { checks.push({ key, figure, ok: null, margyn: null, books: null, diff: null, note: 'could not be compared: ' + String(e.message || e).slice(0, 120) }); } };
  const an = ctx.analytics || {}, wc = an.working_capital || {}, rows = ctx.rows || [];
  // The year as the pages show it: from 1 April, or from the first entry when the books start later.
  const fyFrom = (an.period || {}).from || E.resolvePeriod('this_fy', ctx.now).from.toISOString().slice(0, 10);
  const tally = !ctx.book || !ctx.book.source || ctx.book.source === 'tally';

  if (tally) tallyChecks(ctx, { add, part, notes, an, wc, rows, fyFrom });
  else documentChecks(ctx, { add, part, an, wc, rows, fyFrom });

  /* ---- for every books system: the same figure, wherever it is shown ---- */
  part('cash_flow_ties', 'cash_flow', () => {
    const s = require('./cashFlowStatement').yearStatement(ctx);
    if (s && s.total && s.checks) add('cash_flow_ties', 'cash_flow', num(s.total.closing) - num(s.checks.unexplained), num(s.total.closing), 2, 'opening cash and every movement against closing cash');
  });
  part('months_add_up', 'sales', () => {
    const p = an.period || {}, months = (an.pnl || []).filter((m) => m.month >= fyFrom.slice(0, 7));
    if (p.net_sales != null && months.length) add('months_add_up', 'sales', num(p.net_sales), months.reduce((t, m) => t + num(m.net_sales), 0), slack(months.length * 100), 'the year against its months');
  });
  part('owed_list_recv', 'receivables', () => { if (wc.receivables != null) add('owed_list_recv', 'receivables', wc.receivables, E.billRows(ctx, 'receivable').reduce((t, b) => t + b.amount, 0), slack(rows.length / 10), 'the total against the list of who owes it'); });
  part('owed_list_pay', 'payables', () => { if (wc.payables != null) add('owed_list_pay', 'payables', wc.payables, E.billRows(ctx, 'payable').reduce((t, b) => t + b.amount, 0), slack(rows.length / 10), 'the total against the list of who is owed'); });

  const held = [...new Set(checks.filter((c) => c.ok === false).flatMap((c) => c.holds || []))];
  return { ok: !held.length && checks.every((c) => c.ok !== false), held, checks, books_notes: notes, not_provable: NOT_PROVABLE };
}

/** The agent's report is the last thing a sync sends: rows newer than it mean the sync hasn't finished. */
function midSync(book) {
  const last = Date.parse((book && book.lastSync) || ''), rep = Date.parse((book && book.diagnostics && book.diagnostics.received_at) || '');
  return Number.isFinite(last) && Number.isFinite(rep) && rep < last;
}

/* Tally sends every ledger's own balance, so each figure has a second source inside the same sync. */
function tallyChecks(ctx, { add, part, notes, an, wc, rows, fyFrom }) {
  const sign = debitSign(ctx), files = (ctx.book && ctx.book.files) || {};
  const cur = Array.isArray(files.files) && files.files.length > 1 ? files.files.find((f) => f && f.name === files.current) : null;
  const from = (cur && cur.from) || (((an.quality || {}).balances_period) || {}).from || fyFrom;
  const live = (ctx.ledgers || []).filter((l) => l && l.name && !l.history_only);
  const group = (l) => String(l.primary_group || l.parent || '').trim();

  const fyMove = new Map(), lines = new Map();
  let lopsided = 0, lopsidedAmt = 0;
  for (const r of rows) {
    const net = r.lines.reduce((t, l) => t + num(l.amount), 0);
    if (r.lines.length && Math.abs(net) > 1) { lopsided++; lopsidedAmt += Math.abs(net); }
    for (const l of r.lines) {
      const n = k(l.ledger);
      lines.set(n, (lines.get(n) || 0) + 1);
      if (r.day >= fyFrom) fyMove.set(n, (fyMove.get(n) || 0) + num(l.amount));
    }
  }
  add('entries_balance', null, lopsidedAmt, 0, 1, lopsided ? `${lopsided} entries whose debits and credits differ` : 'every entry\'s debits equal its credits');

  // Movement since a date, by ledger. An opening balance belongs to the start of Tally's own period; where history
  // from before it was moved back to the first entry, Tally's own is kept beside it with its date.
  const since = new Map();
  const movedSince = (day) => {
    if (!since.has(day)) { const m = new Map(); for (const r of rows) if (r.day >= day) for (const l of r.lines) { const n = k(l.ledger); m.set(n, (m.get(n) || 0) + num(l.amount)); } since.set(day, m); }
    return since.get(day);
  };
  const open = (l) => (l.period_opening_balance != null && l.period_from ? { v: l.period_opening_balance, from: String(l.period_from).slice(0, 10) } : l.opening_balance != null ? { v: l.opening_balance, from } : l.closing_balance != null && P_AND_L.test(group(l)) ? { v: 0, from } : null);
  const rolledOn = (l) => { const o = open(l); return o ? sign * num(o.v) - (movedSince(o.from).get(k(l.name)) || 0) : null; };
  /** A ledger's balance today: Tally's own, or its opening and entries where Tally sent none. + is a debit. */
  const balance = (l) => (l.closing_balance != null ? sign * num(l.closing_balance) : rolledOn(l));
  /** Tally's closing balance against its opening and the entries Margyn holds: a missing, extra or changed entry shows here. */
  const gap = (l) => { const r = rolledOn(l); return l.closing_balance == null || r == null ? 0 : sign * num(l.closing_balance) - r; };
  // Tally's own balance is what the pages show, so entries missing from a bank account make "money in and out" doubtful,
  // not the balance. While a sync is still arriving nobody can say which side is behind, so the balance waits as well.
  const arriving = midSync(ctx.book);
  // Balances Margyn itself brought forward from the entries (last year's file was the one read) can't check them.
  const ours = (ctx.asOfGuard && ctx.asOfGuard.decision) === 'rolled_forward';
  const rolled = (key, figure, all, what, holds) => part(key, figure, () => {
    const ls = ours ? [] : all.filter((l) => l.closing_balance != null && rolledOn(l) != null);
    if (all.length && !ls.length) throw new Error('Tally\'s own balances for ' + what + ' are not in this sync');
    const off = ls.map((l) => [l, gap(l)]).filter(([l, g]) => Math.abs(g) > slack(lines.get(k(l.name))));
    add(key, figure, off.reduce((t, [, g]) => t + Math.abs(g), 0), 0, 1, off.length ? `${off.length} of ${ls.length} ${what}: Tally's balance isn't its opening plus the entries held` : `${ls.length} ${what}: opening plus entries is Tally's balance`, arriving || off.some(([l]) => l.unsettled) ? holds.concat(figure) : holds);
  });
  const of = (...b) => live.filter((l) => b.includes(ctx.cls(l.name)));
  const sweep = (l) => /sweep/i.test(l.name) && /deposit/i.test(l.parent || '');
  const od = (l) => E.isBorrowing(ctx, l);
  const money = live.filter((l) => (['bank', 'cash', 'bank_od'].includes(ctx.cls(l.name)) || sweep(l) || od(l)));

  rolled('entries_cash', 'cash', money.filter((l) => !od(l)), 'bank and cash accounts', ['cash_flow']);
  rolled('entries_borrowed', 'borrowed', money.filter(od), 'loan and overdraft accounts', ['cash_flow']);
  rolled('entries_receivables', 'receivables', of('debtor'), 'customer accounts', []);
  rolled('entries_payables', 'payables', of('creditor'), 'supplier accounts', []);
  // Tally's own balance on every income and expense account against the entries: its Profit & Loss, account by account.
  rolled('entries_sales', 'sales', of('sales'), 'sales accounts', ['sales']);
  rolled('entries_profit', 'profit', live.filter((l) => P_AND_L.test(group(l)) || PNL_BUCKET.has(ctx.cls(l.name))), 'income and expense accounts', ['profit']);

  // Cash less borrowing: which side an overdraft is shown on can't hide a difference.
  part('balance_cash', 'cash', () => {
    const cd = E.cashAndDebt(ctx).raw;
    if (!cd) return;
    add('balance_cash', 'cash', num(cd.cash) - num(cd.borrowed) + num(cd.lent), money.reduce((t, l) => t + num(balance(l)), 0), slack(money.length * 10), 'cash less borrowing against those accounts\' balances in Tally');
  });
  // No balance on any of them (an older agent sent names only): nothing to compare with, which is not the same as agreeing.
  const have = (ls) => { if (ls.length && !ls.some((l) => balance(l) != null)) throw new Error('Tally sent no balances for these accounts'); return ls; };
  const owed = (ls, side) => have(ls).reduce((t, l) => t + Math.max(0, side * num(balance(l))), 0);
  part('balance_receivables', 'receivables', () => { if (wc.receivables != null) add('balance_receivables', 'receivables', wc.receivables, owed(of('debtor'), 1), slack(of('debtor').length * 10), 'against every customer\'s balance in Tally'); });
  part('balance_payables', 'payables', () => { if (wc.payables != null) add('balance_payables', 'payables', wc.payables, owed(of('creditor'), -1), slack(of('creditor').length * 10), 'against every supplier\'s balance in Tally'); });

  // Profit by the group each ledger sits under in Tally. A ledger the owner placed elsewhere, or one Tally gives no
  // top group for, is counted where Margyn puts it and named in the note; one Tally itself puts in income or expenses
  // and Margyn leaves out (or the other way round) is a difference.
  part('profit', 'profit', () => {
    const p = an.period || {};
    if (p.net_profit_pre_stock == null) return;
    const own = new Set(Object.keys((ctx.book && ctx.book.overrides) || {}).map(k));
    let byGroup = 0, moved = 0, n = 0; const placed = [];
    for (const l of live) {
      const m = fyMove.get(k(l.name)); if (!m) continue;
      const inTally = P_AND_L.test(group(l)), here = PNL_BUCKET.has(ctx.cls(l.name));
      if (inTally) { byGroup += m; n++; }
      if (inTally !== here && (own.has(k(l.name)) || !l.primary_group)) { moved += here ? m : -m; placed.push(l.name); }
    }
    add('profit', 'profit', p.net_profit_pre_stock, byGroup + moved, slack(rows.length), `${n} income and expense accounts by their Tally group` + (placed.length ? `; ${placed.length} not under an income or expense group, or placed by hand (₹${Math.round(Math.abs(moved)).toLocaleString('en-IN')})` : ''));
  });
  part('sales', 'sales', () => {
    const p = an.period || {};
    if (p.net_sales == null) return;
    let books = 0;
    for (const l of live) { const m = fyMove.get(k(l.name)); if (m && ctx.cls(l.name) === 'sales') books += m; }
    add('sales', 'sales', p.net_sales, books, slack(rows.length), 'against the sales accounts\' own movement this year');
  });

  // An account made since the balances were read has entries here and no balance yet, so its total is short by it.
  const behind = ctx.balancesBehind;
  if (behind && behind.new_accounts.length) for (const [figure, side] of [['receivables', /sales|credit_note/], ['payables', /purchase|debit_note/]]) {
    const n = behind.new_accounts.filter((x) => side.test(x.side || '')).length;
    if (n) add('new_accounts_' + figure, figure, n, 0, 0, `${n} account${n === 1 ? '' : 's'} with entries whose balance hasn't arrived yet`);
  }
  // Tally's own Profit & Loss total arrives with every sync, as the balance of its "Profit & Loss A/c". It is worked out by
  // Tally from everything in the file, so it proves sales, costs and how Margyn sorted them in one go. Tally's figure is
  // after the change in stock and includes entries dated ahead; Margyn's is before stock and as of today, so both are added.
  const isStock = (l) => ctx.cls(l.name) === 'stock';
  const plAc = live.find((l) => /^profit\s*(&|and)\s*loss\s*(a\/?c|account)\.?$/i.test(String(l.name).trim()));
  part('tally_profit', 'profit', () => {
    const p = an.period || {}, fyStart = E.resolvePeriod('this_fy', ctx.now).from.toISOString().slice(0, 10);
    if (!plAc || plAc.closing_balance == null || p.net_profit_pre_stock == null) return;
    if (ours || from < fyStart || from > fyFrom) throw new Error('Tally\'s balances cover a different period from this year');
    const o = open(plAc), own = new Set(Object.keys((ctx.book && ctx.book.overrides) || {}).map(k));
    const tallys = -(sign * num(plAc.closing_balance) - (o ? sign * num(o.v) : 0)) - (movedSince(from).get(k(plAc.name)) || 0);
    const stock = live.filter(isStock).reduce((t, l) => { const x = open(l); return t + (l.closing_balance == null ? 0 : sign * num(l.closing_balance) - (x ? sign * num(x.v) : 0)); }, 0);
    let ahead = 0, byHand = 0;
    // What was really taken off each account, not every entry dated ahead: some were never in Tally's balance.
    for (const l of live) if (l.future_entries_backed_out && PNL_BUCKET.has(ctx.cls(l.name))) ahead += num(l.future_entries_backed_out);
    // Entries newer than that total aren't in it.
    if (behind) for (const [n, a] of behind.moved) if (PNL_BUCKET.has(ctx.cls(n))) ahead -= a;
    // An account the owner placed by hand on the other side of the line from Tally's group is a choice, not a mistake.
    for (const l of live) { if (!own.has(k(l.name))) continue; const here = PNL_BUCKET.has(ctx.cls(l.name)), there = P_AND_L.test(group(l)); if (here !== there) byHand += (here ? 1 : -1) * (movedSince(from).get(k(l.name)) || 0); }
    add('tally_profit', 'profit', p.net_profit_pre_stock + stock + ahead - byHand, tallys, slack(rows.length / 10), 'with the change in stock and entries dated ahead, against Tally\'s own Profit & Loss');
  });
  // Every account together: an entry moves two sides, so all closing balances net to what all openings net to. One
  // account left out of the sync breaks it.
  part('trial_balance', null, () => {
    if (ours) throw new Error('balances were brought forward by Margyn');
    // Tally moves the Profit & Loss and stock accounts without an entry: they are checked above, and stand here at their entries.
    let cl = 0, op = 0, n = 0;
    for (const l of live) { const o = open(l); if (l.closing_balance == null && !(o && num(o.v))) continue; n++; cl += num(l === plAc || isStock(l) ? rolledOn(l) : balance(l)); if (o) op += sign * num(o.v); }
    if (!n) throw new Error('Tally sent no balances');
    add('trial_balance', null, cl, op, slack(n * 10), `${n} accounts: closing balances net to the same as the openings`);
  });
  // Tally's own count of entries, month by month, from the agent's last full read. Later edits can only be fewer by deletion,
  // so a month Margyn holds less of than Tally counted is entries that didn't arrive.
  part('entry_count', null, () => {
    const months = ((ctx.book.diagnostics || {}).vouchers || {}).months;
    if (!months) return;
    const held = {}; let short = 0, all = 0; const where = [];
    for (const v of ((ctx.book.vouchers) || []).concat(ctx.future || [], ((an.quality || {}).set_aside_deleted) || [])) if (v && v.date && v.is_cancelled !== true) { const d = A.parseDate(v.date); if (d) { const m = d.toISOString().slice(0, 7); held[m] = (held[m] || 0) + 1; } }
    for (const m of Object.keys(months)) { const t = months[m] && months[m].tally; if (t == null) continue; all += +t; const miss = +t - (held[m] || 0); if (miss > 0) { short += miss; where.push(m); } }
    add('entry_count', null, all - short, all, 0, where.length ? `${short} entries Tally counted aren't held: ${where.join(', ')}` : `no month is short of Tally's own count (${all.toLocaleString('en-IN')} entries)`);
  });
  part('account_count', null, () => {
    const sent = ((ctx.book.diagnostics || {}).ledgers || {}).received;
    if (sent == null) return;
    const have = (ctx.book.ledgers || []).filter((l) => l && !l.history_only).length;
    add('account_count', null, Math.min(have, +sent), +sent, 0, `${sent} accounts sent by Tally, ${have} held`);
  });

  part('opening_balances', null, () => {
    const o = live.reduce((t, l) => t + sign * num(l.period_opening_balance != null ? l.period_opening_balance : l.opening_balance), 0);
    // Tally itself shows this as "Difference in opening balances": the accountant's to fix, and no figure here is wrong by it.
    if (Math.abs(o) > 1) notes.push(`Opening balances in Tally don't net to zero: out by ₹${Math.round(Math.abs(o)).toLocaleString('en-IN')}.`);
  });
}

/* Zoho Books and Odoo: open invoices and bills are what is owed, and the bank accounts carry their own balance. */
function documentChecks(ctx, { add, part, wc, rows, fyFrom, an }) {
  const docs = (dir) => ((ctx.book && ctx.book.bills) || []).filter((b) => b && b.direction === dir && !b.advance).reduce((t, b) => t + Math.abs(num(b.closing_balance)), 0);
  part('documents_receivables', 'receivables', () => { if (wc.receivables != null) add('documents_receivables', 'receivables', wc.receivables, docs('receivable'), 2, 'against every open invoice'); });
  part('documents_payables', 'payables', () => { if (wc.payables != null) add('documents_payables', 'payables', wc.payables, docs('payable'), 2, 'against every open bill'); });
  part('sales', 'sales', () => {
    const p = an.period || {};
    if (p.net_sales == null) return;
    let books = 0, n = 0;
    for (const r of rows) if (r.day >= fyFrom) for (const l of r.lines) if (l.bucket === 'sales') { books += num(l.amount); n++; }
    add('sales', 'sales', p.net_sales, books, slack(n), 'against the sales accounts\' own entries this year');
  });
  part('profit', 'profit', () => {
    const p = an.period || {};
    if (p.net_profit_pre_stock == null) return;
    let books = 0, n = 0;
    for (const r of rows) if (r.day >= fyFrom) for (const l of r.lines) if (PNL_BUCKET.has(l.bucket)) { books += num(l.amount); n++; }
    add('profit', 'profit', p.net_profit_pre_stock, books, slack(n), 'against every income and expense entry this year');
  });
  part('balance_cash', 'cash', () => {
    const cd = E.cashAndDebt(ctx).raw;
    const own = (ctx.ledgers || []).filter((l) => l && l.closing_balance != null && ['bank', 'cash', 'bank_od'].includes(ctx.cls(l.name)));
    if (!cd || !own.length) return;
    add('balance_cash', 'cash', num(cd.cash) - num(cd.borrowed) + num(cd.lent), own.reduce((t, l) => t + debitSign(ctx) * num(l.closing_balance), 0), 2, 'against the bank and cash accounts\' own balances');
  });
}

/** The check for these prepared books, worked out once per context. A check that fails outright holds nothing and is reported. */
function forCtx(ctx) {
  if (!ctx) return null;
  if (ctx._figures === undefined) {
    try { ctx._figures = check(ctx); } catch (e) { ctx._figures = { ok: null, held: [], checks: [], books_notes: [], error: String(e.message || e).slice(0, 160) }; }
  }
  return ctx._figures;
}
const isHeld = (ctx, figure) => { const f = forCtx(ctx); return !!(f && f.held.includes(figure)); };
/** What a customer's screen may know: which figures, never the difference. */
function publicView(ctx) { const f = forCtx(ctx); return { held: f ? f.held.map((x) => ({ figure: x, label: LABEL[x] })) : [] }; }

/* Which figures each tool's answer rests on. */
const TOOL_FIGURES = {
  books_summary: ['sales', 'profit', 'cash_flow'], cash_and_loans: ['cash', 'borrowed'], cash_flow_statement: ['cash', 'cash_flow'], borrowing_history: ['borrowed'],
  customer_or_vendor: ['receivables', 'payables'], what_needs_attention: ['receivables', 'payables', 'sales', 'profit'], opening_read: ['receivables', 'payables', 'sales', 'profit', 'cash']
};
function figuresFor(name, input) {
  const i = input || {};
  if (name === 'money_owed') return [/pay|owe them|vendor|supplier/i.test(i.direction || '') ? 'payables' : 'receivables'];
  if (name === 'books_breakdown') return /receipt|payment/i.test(i.measure || '') ? ['cash_flow'] : /profit|margin/i.test(i.measure || '') ? ['sales', 'profit'] : ['sales'];
  return TOOL_FIGURES[name] || [];
}
/** A tool's answer, with a line saying which of its figures are not confirmed yet. Unchanged when they all agree. */
function label(name, input, out, ctx) {
  if (!out || typeof out !== 'object' || out.error) return out;
  const hit = figuresFor(name, input).filter((x) => isHeld(ctx, x));
  if (!hit.length) return out;
  const words = hit.map((x) => LABEL[x]).join(', ');
  return Object.assign({ not_confirmed_yet: `Margyn is still matching ${words} with the books after the last sync. Say that first, in one plain sentence, before giving any of those figures, and don't state them as final.` }, out);
}

/* ---------------- kept for the Ops page ---------------- */
// In the private Storage bucket, which only the server can read: a table the account can select would show the
// customer our own open question about their figures.
const pathFor = (userId) => `${userId}/figure-check.json`;

async function record(userId, ctx, opts) {
  const o = opts || {}, td = require('./tallyData'), f = forCtx(ctx);
  if (!f) return null;
  const now = new Date(o.now || Date.now()).toISOString();
  const prev = await td.readSaved(pathFor(userId)).catch(() => null);
  const bad = f.checks.filter((c) => c.ok === false).map((c) => c.key);
  const since = {};
  for (const key of bad) since[key] = (prev && prev.since && prev.since[key]) || now;
  const row = { at: now, last_sync: ctx.lastSync || null, source: ctx.source || (ctx.book && ctx.book.source) || 'tally', ok: f.ok, held: f.held, checks: f.checks, books_notes: f.books_notes, error: f.error || null, since, mid_sync: !!o.midSync };
  await td.writeSaved(pathFor(userId), row);
  return row;
}

/** Run after a sync has finished: read the books as they now stand, compare, keep the result. Never throws. */
async function afterSync(userId, opts) {
  try {
    const { ctx } = await require('./booksTools').contextFor(userId);
    if (!ctx || !ctx.rows.length) return null;
    const mid = await require('./tallyData').syncState(userId).catch(() => ({ mid: false }));
    const row = await record(userId, ctx, Object.assign({ midSync: mid.mid }, opts));
    if (row && row.ok === false) console.warn('[figureCheck] figures differ:', row.held.join(',') || row.checks.filter((c) => c.ok === false).map((c) => c.key).join(','));
    return row;
  } catch (e) { console.error('[figureCheck]', String(e.message || e).slice(0, 160)); return null; }
}

/** Let work carry on after the answer has gone (Vercel's own hook), so a sync never waits for this. */
function inBackground(work) {
  try {
    const c = globalThis[Symbol.for('@vercel/request-context')], x = c && c.get && c.get();
    if (x && typeof x.waitUntil === 'function') { x.waitUntil(work()); return true; }
  } catch (e) { /* not on Vercel */ }
  return false;
}

/** Every account's last check for the Ops page, the ones that differ first. ids: accounts with books. */
async function forOps(ids) {
  const td = require('./tallyData');
  const out = await Promise.all((ids || []).map(async (id) => {
    const r = await td.readSaved(pathFor(id)).catch(() => null);
    if (!r) return { user_id: id, state: 'waiting' };
    const bad = (r.checks || []).filter((c) => c.ok === false), skipped = (r.checks || []).filter((c) => c.ok === null);
    return { user_id: id, state: r.mid_sync ? 'syncing' : r.error || skipped.length ? (bad.length ? 'differs' : 'partial') : bad.length ? 'differs' : 'agrees', at: r.at, last_sync: r.last_sync, source: r.source,
      agreed: (r.checks || []).filter((c) => c.ok === true).length, held: (r.held || []).map((x) => LABEL[x] || x),
      differs: bad.map((c) => ({ what: c.figure ? LABEL[c.figure] : 'entries', key: c.key, margyn: c.margyn, books: c.books, diff: c.diff, note: c.note, since: (r.since || {})[c.key] || null })),
      not_compared: skipped.map((c) => c.key), books_notes: r.books_notes || [], error: r.error || null };
  }));
  const rank = { differs: 0, partial: 1, waiting: 2, syncing: 3, agrees: 4 };
  return out.sort((a, b) => rank[a.state] - rank[b.state]);
}

module.exports = { check, forCtx, isHeld, publicView, label, figuresFor, record, afterSync, inBackground, forOps, LABEL, NOT_PROVABLE };
