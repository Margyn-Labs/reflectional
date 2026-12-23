/**
 * _lib/cashFlowModel.js
 * How money actually moves through the business, and a 13-week cash forecast learned from it (2026-10-04).
 *
 * The first forecast (app/js/19a-forecast.js) assumed: every customer pays 15 days late, one flat monthly
 * sales figure from week 9, costs spread evenly, GST on the 20th. This one learns from the books instead:
 *
 *  1. Movements: every entry that touches a bank or cash account, filed by what it was for (customers,
 *     suppliers, running costs, tax, loans and transfers), and the balance of cash, receivables and payables
 *     at the end of every day this year.
 *  2. How each customer really pays: their receipts are matched to their invoices oldest-first (FIFO), giving
 *     days from invoice to money in, weighted by amount: the middle (p50) and the spread (p25, p75).
 *     Customers with too little history use everyone's pattern.
 *  3. Recurring payments: the same account paid in at least 3 of the last 4 months, similar amounts, around
 *     the same day (salaries, rent, EMIs, partner pay), forecast on that day.
 *  4. Known items: entries already in the books for later dates (EMIs entered ahead), GST from the books on
 *     the 20th, and customers' promises to pay (from payment chases) on the promised date.
 *  5. Pace: recent weekly sales (collected the way customers actually pay), supplier payments and other
 *     running costs, from the last 8 complete weeks (median, so one odd week doesn't swing it).
 *  6. A range: likely / cautious / hopeful, from each customer's own spread.
 *  7. It checks itself: the same model run as of 4, 8 and 12 weeks ago, using only what was known then,
 *     against what actually happened. If customers paid less than it expected, it scales collections by the
 *     ratio it saw (bounded), and says so.
 *
 * Pure: takes a booksEngine ctx (prepare()) and plain inputs, returns plain data. No I/O.
 * Conventions: entry amounts are debit-negative; money into the bank = -amount on a bank/cash line.
 * CommonJS, zero-npm.
 */

const A = require('./tallyAnalytics');

const DAY = 86400000;
const HORIZON_DAYS = 91;
const HALF_LIFE = 60;   // days: a payment this long ago counts half as much as one today when learning habits
const WEEKS = 13;
const CASH = new Set(['bank', 'cash']);
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r0 = (n) => Math.round(num(n));
const keyOf = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').replace(/&#(1[03]|x0?[ad]);/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (k) => Date.parse(String(k).slice(0, 10) + 'T00:00:00Z');
const median = (a) => { const s = a.slice().sort((x, y) => x - y); if (!s.length) return 0; const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Weighted percentile of [{v, w}]. */
function wPct(samples, p) {
  const s = samples.filter((x) => x.w > 0).sort((a, b) => a.v - b.v);
  const tot = s.reduce((t, x) => t + x.w, 0);
  if (!tot) return null;
  let acc = 0;
  for (const x of s) { acc += x.w; if (acc >= p * tot) return x.v; }
  return s[s.length - 1].v;
}

const CATEGORY_OF = {
  debtor: 'customers', sales: 'customers', creditor: 'suppliers', purchases: 'suppliers', tax: 'tax',
  opex: 'running_costs', direct_expense: 'running_costs', direct_income: 'other_income', other_income: 'other_income',
  bank_od: 'transfers_loans', balance_sheet: 'transfers_loans', stock: 'transfers_loans'
};
const CATEGORY_LABEL = {
  customers: 'From customers', suppliers: 'To suppliers', running_costs: 'Running costs', tax: 'GST and taxes',
  transfers_loans: 'Loans, overdraft and transfers', other_income: 'Other income', other: 'Other'
};

/* ------------------------------------------------------------------ 1. movements */

/** "GST PAID" and the like are GST whichever group they sit in (often Provisions): as a transfer, the forecast never saw the GST go out. */
const isGst = (l) => A.GST_NAME.test(l.ledger || '') && !A.NOT_GST.test(l.ledger || '') && !A.PL_BUCKETS.includes(l.bucket) && l.bucket !== 'debtor' && l.bucket !== 'creditor';
/** Wages, PF and expenses first booked as payable, then paid: running costs, though the account sits under Current Liabilities or Provisions. */
const DUES = /\b(salar(?:y|ies)|wages?|bonus|stipend|remuneration|provident|p\.?f\.?|e\.?p\.?f\.?|e\.?s\.?i\.?c?|gratuity|professional\s+tax|audit\s+fees?|rent|electricity|expenses?)\b/i;
const isDues = (l) => l.bucket === 'balance_sheet' && DUES.test(l.ledger || '') && !/advance|deposit|prepaid|receivable|loan/i.test(l.ledger || '');
const TAX_DUES = /\bt\.?[dc]\.?s\b|income\s*tax|advance\s*tax/i;
const categoryOf = (l) => (!l ? 'other' : isGst(l) || (l.bucket === 'balance_sheet' && TAX_DUES.test(l.ledger || '')) ? 'tax' : isDues(l) ? 'running_costs' : CATEGORY_OF[l.bucket] || 'other');
/** One event per entry that moved money in or out of the bank: { ms, day, amount (+in/−out), category, ledger, party }. */
/**
 * Is this line the business's own cash? Bank, cash and a sweep deposit (booksEngine.moneyByRow), the accounts
 * analytics.cash adds up; money swept into the deposit hasn't gone anywhere. o.overdraft: overdraft and cash credit too.
 */
function isCashLine(ctx, l, o) {
  const m = ctx.moneyAccounts, k = m && A.nameKey(l.ledger);
  if (o && o.overdraft && (l.bucket === 'bank_od' || (m && m.od.has(k)))) return true;
  if (m && m.od.has(k)) return false;
  return CASH.has(l.bucket) || !!(m && m.cash.has(k));
}
function cashEvents(ctx, rows, o) {
  const out = [];
  for (const r of rows || ctx.rows) {
    let move = 0;
    const others = [];
    for (const l of r.lines) { if (isCashLine(ctx, l, o)) move += -l.amount; else others.push(l); }
    if (Math.abs(move) < 0.5) continue;   // a transfer between two bank accounts nets to nothing
    // One receipt or payment for several customers or suppliers: one event each, not all of it on the first.
    const who = others.filter((l) => (l.bucket === 'debtor' || l.bucket === 'creditor') && Math.sign(l.amount) === Math.sign(move));
    if (who.length > 1 && new Set(who.map((l) => l.bucket)).size === 1 && new Set(who.map((l) => keyOf(l.ledger))).size > 1) {
      const tot = who.reduce((t, l) => t + l.amount, 0), rest = others.filter((l) => !who.includes(l)).reduce((t, l) => t + Math.abs(l.amount), 0);
      if (rest <= 0.25 * Math.abs(tot)) {
        for (const l of who) out.push({ ms: r.dt.getTime(), day: r.day, amount: move * l.amount / tot, category: categoryOf(l), ledger: l.ledger, party: l.ledger, kind: r.kind });
        continue;
      }
    }
    const top = others.slice().sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];
    out.push({ ms: r.dt.getTime(), day: r.day, amount: move, category: categoryOf(top), ledger: top ? top.ledger : null, party: r.party || null, kind: r.kind });
  }
  return out;
}

/** The same for entries dated after today (already in the books: EMIs, post-dated cheques). */
function futureEvents(ctx) {
  const out = [];
  for (const v of ctx.future || []) {
    if (!v || v.is_cancelled === true) continue;
    const ms = dayMs(String(v.date).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'));
    if (!Number.isFinite(ms)) continue;
    let move = 0; const others = [];
    for (const e of Array.isArray(v.entries) ? v.entries : []) {
      if (!e || !e.ledger) continue;
      const b = ctx.cls(e.ledger);
      if (isCashLine(ctx, { ledger: e.ledger, bucket: b })) move += -num(e.amount); else others.push({ ledger: e.ledger, bucket: b, amount: num(e.amount) });
    }
    if (Math.abs(move) < 0.5) continue;
    const top = others.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))[0];
    out.push({ ms, day: dayKey(ms), amount: move, category: categoryOf(top), ledger: top ? others.filter((x) => Math.abs(x.amount) >= 1).slice(0, 2).map((x) => x.ledger).join(' + ') || top.ledger : null, keys: others.filter((x) => Math.abs(x.amount) >= 1).map((x) => keyOf(x.ledger)), party: v.party_name || (top && (top.bucket === 'debtor' || top.bucket === 'creditor') ? top.ledger : null), narration: v.narration || null });
  }
  return out.sort((a, b) => a.ms - b.ms);
}

/** The day Tally's opening balances are for (start of its balance period), or null when it isn't known. */
function sinceOpening(ctx) {
  const bp = (((ctx || {}).analytics || {}).quality || {}).balances_period;
  return bp && /^\d{4}-\d{2}-\d{2}$/.test(String(bp.from || '')) ? bp.from : null;
}

function balanceSign(ctx) {
  const bs = ((ctx.analytics || {}).quality || {}).balance_sign || {};
  const eff = bs.effective || (!bs.convention || bs.convention === 'unknown' ? 'opposite' : bs.convention);
  return (b) => (eff === 'same' ? -num(b) : num(b));
}

/** Today's balance of every customer and supplier account (debit-positive), from the ledgers. */
function partyBalancesToday(ctx) {
  const debitPos = balanceSign(ctx);
  const move = new Map();
  // Every entry held, older years' files included. Do not limit this to the current balance period: for a
  // ledger Tally sends with a blank balance, the opening held here and the whole history of entries add up to
  // what Tally shows (nothing owed); with this year's entries alone, 11 Care Hygiene customers who cleared their
  // balance last year came back as owing ₹1.08 Cr (12 Oct 2026, PR #117, reverted in #119).
  for (const r of ctx.rows) for (const l of r.lines) { const k = keyOf(l.ledger); move.set(k, (move.get(k) || 0) + l.amount); }
  const out = new Map();   // key -> { name, bucket, balance, opening }
  for (const l of ctx.ledgers || []) {
    const b = ctx.cls(l.name);
    if (b !== 'debtor' && b !== 'creditor') continue;
    let bal = null;
    if (l.closing_balance != null) bal = debitPos(l.closing_balance);
    else if (l.opening_balance != null) bal = debitPos(l.opening_balance) - (move.get(keyOf(l.name)) || 0);
    out.set(keyOf(l.name), { name: l.name, bucket: b, balance: bal, opening: l.opening_balance != null ? debitPos(l.opening_balance) : null });
  }
  return out;
}

/**
 * End-of-week cash, receivables and payables for the year, and days to collect.
 * Cash from analytics.cash_history; receivables/payables walked back from today's ledger balances.
 */
function positionHistory(ctx) {
  const pts = (((ctx.analytics || {}).cash_history) || {}).points || [];
  if (!pts.length) return null;
  let recvToday = 0, payToday = 0;
  const owedBy = new Map(), partyDay = new Map();
  const booksOnly = /^(zoho|odoo)$/.test(String((ctx.book && ctx.book.source) || ''));
  if (booksOnly) {
    // Zoho Books / Odoo: customer and supplier accounts carry no balance, their open invoices and bills are what is
    // owed (the Receivables and Payables pages' totals). From the ledgers it read ₹0 today and walked back to
    // −₹3.68 Cr owed last December (1 Nov 2026).
    for (const b of ctx.billsAsInTally || ctx.bills || []) {
      const amt = Math.abs(num(b.closing_balance)) * (b.advance ? -1 : 1);
      if (b.direction === 'payable') payToday += amt; else recvToday += amt;
    }
  } else {
    // Party by party: an advance you gave one supplier doesn't make you owe the others less. Netting them showed
    // suppliers owed ₹40 L less here than on every other page (23 Dec 2026).
    for (const [k, x] of partyBalancesToday(ctx)) { if (x.balance == null) continue; const v = x.bucket === 'debtor' ? x.balance : -x.balance; owedBy.set(k, { debtor: x.bucket === 'debtor', v }); if (v > 0) { if (x.bucket === 'debtor') recvToday += v; else payToday += v; } }
  }
  const recvMove = new Map(), payMove = new Map(), salesDay = new Map();
  for (const r of ctx.rows) {
    for (const l of r.lines) {
      if (owedBy.has(keyOf(l.ledger))) { if (!partyDay.has(r.day)) partyDay.set(r.day, []); partyDay.get(r.day).push([keyOf(l.ledger), l.amount]); }
      if (l.bucket === 'debtor') recvMove.set(r.day, (recvMove.get(r.day) || 0) - l.amount);
      if (l.bucket === 'creditor') payMove.set(r.day, (payMove.get(r.day) || 0) + l.amount);
    }
    if (r.kind === 'sales') salesDay.set(r.day, (salesDay.get(r.day) || 0) + r.total);
    if (r.kind === 'credit_note') salesDay.set(r.day, (salesDay.get(r.day) || 0) - r.total);
  }
  const days = pts.map((p) => p.date);
  let recv = recvToday, pay = payToday;
  const byDay = new Map();
  for (let i = days.length - 1; i >= 0; i--) {
    byDay.set(days[i], { recv, pay });
    if (!booksOnly) {
      for (const [k, a] of partyDay.get(days[i]) || []) {
        const p = owedBy.get(k), was = Math.max(0, p.v);
        p.v += p.debtor ? a : -a;   // back to the balance before this entry
        if (p.debtor) recv += Math.max(0, p.v) - was; else pay += Math.max(0, p.v) - was;
      }
      continue;
    }
    recv -= recvMove.get(days[i]) || 0;
    pay -= payMove.get(days[i]) || 0;
  }
  const salesCum = []; let acc = 0;
  for (const d of days) { acc += salesDay.get(d) || 0; salesCum.push(acc); }
  const weekly = [];
  for (let i = days.length - 1; i >= 0; i -= 7) {
    const d = days[i], b = byDay.get(d);
    const from = Math.max(0, i - 90);
    const sales90 = salesCum[i] - (from > 0 ? salesCum[from - 1] : 0);
    const spanDays = i - from + 1;
    weekly.push({ date: d, cash: r0(pts[i].cash), receivables: r0(b.recv), payables: r0(b.pay),
      // Days to collect: what customers owe over the last 90 days' sales per day (needs 60+ days of history).
      // Per day the way Margin's "Days to get paid" counts it (tallyAnalytics: the sales since 90 days back over 90), so
      // this week's figure and Margin's agree (241 beside 240, 1 Nov 2026).
      days_to_collect: spanDays >= 60 && sales90 > 0 ? Math.round(b.recv / (sales90 / (booksOnly ? Math.min(90, spanDays) : spanDays))) : null });   // Tally unchanged
  }
  // Zoho Books / Odoo: this week's days to collect is Margin's own "Days to get paid" (it reads to the last entry,
  // this walks to today, so they rounded 239 against 240, 1 Nov 2026).
  const mDso = num(((ctx.analytics || {}).working_capital || {}).dso_days);
  if (weekly.length && mDso > 0) weekly[0].days_to_collect = Math.round(mDso);
  return { weeks: weekly.reverse(), receivables_today: r0(recvToday), payables_today: r0(payToday) };
}

/* ------------------------------------------------------------------ 2. how customers pay */

/**
 * FIFO: each customer's receipts and credits settle their oldest open invoices first (and each supplier's
 * payments their oldest bills, with bucket 'creditor').
 * Zoho Books and Odoo keep each invoice's own balance, so an invoice still unpaid today took no payment: there,
 * receipts settle only what was actually paid, oldest first (`keep` = what is still open today). Plain FIFO put
 * MARGYN DEMO's payments for new invoices against year-old unpaid ones: "a typical invoice is paid in 333 days"
 * when Zoho's paid invoices took 25 (30 Oct 2026). Tally's bill lists can miss knocked-off bills (billTieOut.js),
 * so Tally stays plain FIFO.
 * Only entries on or before `cutMs` are used, so the same function rebuilds the past (for self-checks).
 * Returns { parties: Map key -> { name, open:[{ms|null, amt}], samples:[{v:days, w:amt}], lastReceiptMs }, pool:[{v,w}] }.
 */
function partyHabits(ctx, cutMs, bucket) {
  const want = bucket || 'debtor', sg = want === 'creditor' ? -1 : 1;   // a supplier's bill is a credit
  const debitPos = balanceSign(ctx);
  const openToday = new Map();   // invoice / bill number -> still open today (Zoho Books, Odoo)
  if (/^(zoho|odoo)$/.test(String((ctx.book && ctx.book.source) || ''))) {
    for (const b of ctx.billsAsInTally || ctx.bills || []) {
      if (!b.bill_ref || b.advance || (want === 'creditor') !== (b.direction === 'payable')) continue;
      openToday.set(String(b.bill_ref), (openToday.get(String(b.bill_ref)) || 0) + Math.abs(num(b.closing_balance)));
    }
  }
  const parties = new Map();
  const P = (name) => {
    const k = keyOf(name);
    if (!parties.has(k)) parties.set(k, { name, open: [], advance: 0, samples: [], lastReceiptMs: null });
    return parties.get(k);
  };
  for (const l of ctx.ledgers || []) {
    if (ctx.cls(l.name) !== want || l.opening_balance == null) continue;
    const ob = sg * debitPos(l.opening_balance);
    if (ob > 0.5) P(l.name).open.push({ ms: null, amt: ob });   // carried from last year: date unknown
    else if (ob < -0.5) P(l.name).advance += -ob;
  }
  for (const r of ctx.rows) {
    const ms = r.dt.getTime();
    if (ms > cutMs) break;   // rows are in date order
    const cashIn = r.lines.some((l) => isCashLine(ctx, l, { overdraft: true }));
    for (const l of r.lines) {
      if (l.bucket !== want) continue;
      const p = P(l.ledger), amount = sg * l.amount;
      if (amount < 0) {   // they owe more / we owe more (an invoice or a bill)
        let amt = -amount;
        if (p.advance > 0) { const use = Math.min(p.advance, amt); p.advance -= use; amt -= use; if (cashIn === false && use > 0) p.samples.push({ v: 0, w: use, at: ms }); }
        if (amt > 0.5) p.open.push({ ms, amt, ref: r.number || null, keep: Math.min(amt, openToday.get(String(r.number)) || 0) });
      } else if (amount > 0) {   // settled (or a credit/debit note, a write-off)
        let amt = amount;
        if (cashIn) p.lastReceiptMs = ms;
        while (amt > 0.5) {
          const i = p.open.findIndex((x) => x.amt - (x.keep || 0) > 0.5);
          if (i < 0) break;
          const inv = p.open[i], use = Math.min(inv.amt - (inv.keep || 0), amt);
          if (cashIn && inv.ms != null) p.samples.push({ v: Math.max(0, Math.round((ms - inv.ms) / DAY)), w: use, at: ms });
          inv.amt -= use; amt -= use;
          if (inv.amt <= 0.5) p.open.splice(i, 1);
        }
        if (amt > 0.5) p.advance += amt;
      }
    }
  }
  const pool = [];
  for (const p of parties.values()) pool.push(...p.samples);
  return { parties, pool };
}
const customerHabits = (ctx, cutMs) => partyHabits(ctx, cutMs, 'debtor');

/**
 * Which creditors are trade suppliers and which are people the business owes for something else (2026-10-26).
 * Care Hygiene keeps commission agents, staff and the owner's family under Sundry Creditors, so "₹50 L overdue
 * to suppliers" was mostly commission and family balances that are paid on their own timetable.
 * Judged from what each creditor's credits were booked against: a purchase means a trade supplier; salary,
 * wages or commission expense means one of those. A creditor whose name says commission or salary is that.
 * Family: a creditor (not mostly purchases) sharing a surname with the people the business borrows from or who
 * own it (Unsecured Loans, Capital), or a HUF. Everything else stays a trade supplier.
 * Returns Map(keyOf(name) -> 'trade' | 'commission' | 'salary' | 'family'), cached on ctx.
 */
const NON_TRADE_LABEL = { commission: 'Commission', salary: 'Salaries', family: 'Family and owners' };
const COMMISSION_RE = /\bcommission\b|\bcomm\b|brokerage|incentive/i;
const SALARY_RE = /\bsalar(y|ies)\b|\bwages?\b|stipend|\bbonus\b|remunerat/i;
function creditorKinds(ctx) {
  if (ctx._creditorKinds) return ctx._creditorKinds;
  const surnames = new Set();
  for (const l of ctx.ledgers || []) {
    if (!l || !l.name || !/unsecured\s*loans?|capital|partners?|proprietor|drawings?|directors?/i.test(l.parent || '')) continue;
    const words = String(l.name).split(/\s+-|\(|-\s|-(?=loan)/i)[0].replace(/\b(loans?|a\/?c|account|capital|dr|cr|d)\b\.?/gi, ' ').trim().split(/\s+/).filter((w) => /^[a-z]{3,}$/i.test(w));
    if (words.length >= 2 && words.length <= 4) surnames.add(words[words.length - 1].toLowerCase());
  }
  const by = new Map();
  for (const r of ctx.rows || []) {
    const party = r.lines.filter((l) => l.bucket === 'creditor' && l.amount > 0);
    if (!party.length) continue;
    const against = { trade: 0, commission: 0, salary: 0, other: 0 };
    for (const l of r.lines) {
      if (l.amount >= 0 || l.bucket === 'tax' || l.bucket === 'creditor') continue;
      const kind = l.bucket === 'purchases' || l.bucket === 'stock' || r.kind === 'purchase' ? 'trade'
        : COMMISSION_RE.test(l.ledger) ? 'commission' : SALARY_RE.test(l.ledger) ? 'salary' : 'other';
      against[kind] += -l.amount;
    }
    const tot = against.trade + against.commission + against.salary + against.other;
    if (!tot) continue;
    for (const p of party) {
      const k = keyOf(p.ledger), g = by.get(k) || { trade: 0, commission: 0, salary: 0, other: 0 };
      for (const kind of Object.keys(against)) g[kind] += p.amount * against[kind] / tot;
      by.set(k, g);
    }
  }
  const out = new Map();
  const names = new Map();
  for (const l of ctx.ledgers || []) if (l && l.name && ctx.cls(l.name) === 'creditor') names.set(keyOf(l.name), l.name);
  for (const k of by.keys()) if (!names.has(k)) names.set(k, k);
  for (const [k, name] of names) {
    const g = by.get(k) || { trade: 0, commission: 0, salary: 0, other: 0 };
    const tot = g.trade + g.commission + g.salary + g.other;
    const share = (x) => (tot > 0 ? x / tot : 0);
    let kind = 'trade';
    if (COMMISSION_RE.test(name)) kind = 'commission';
    else if (SALARY_RE.test(name)) kind = 'salary';
    else if (share(g.trade) >= 0.5) kind = 'trade';
    else if (share(g.commission) >= 0.6) kind = 'commission';
    else if (share(g.salary) >= 0.6) kind = 'salary';
    else {
      const words = String(name).toLowerCase().split(/[^a-z]+/).filter(Boolean);
      if (words.includes('huf') || (words.length >= 2 && words.length <= 4 && words.some((w) => surnames.has(w)))) kind = 'family';
    }
    out.set(k, kind);
  }
  ctx._creditorKinds = out;
  return out;
}
const creditorKindOf = (ctx, name) => creditorKinds(ctx).get(keyOf(name)) || 'trade';

/**
 * What is owed to each supplier today, bill by bill, rebuilt from the entries (2026-10-04).
 * For books where Tally doesn't keep supplier bills one by one (working_capital.suppliers_tracked_billwise ===
 * false): Tally's bill list then holds a handful of stray bills (Care Hygiene: 5 vendors, ₹25 L) while the
 * supplier ledgers carry the real balance (₹1.4 Cr+). Each supplier's payments, returns and debit notes settle
 * their oldest bills first (the same FIFO the forecast learns supplier habits from), what's left is open.
 * Expected payment date = bill date + how long this business usually takes to pay that supplier (its own
 * history, else everyone's). A balance carried from last year has no bill date: dated the start of the year.
 * Money paid ahead to a supplier is reported apart, never netted against what is owed to others.
 * Returns { items: [{ party, ref, amount, bill_day|null, due_day, carried }], total, advances, usual_days }.
 */
function supplierOpenItems(ctx) {
  const sup = partyHabits(ctx, Infinity, 'creditor');
  const today = ctx.today instanceof Date ? ctx.today : new Date(ctx.today);
  const fyStart = Date.UTC(today.getUTCMonth() >= 3 ? today.getUTCFullYear() : today.getUTCFullYear() - 1, 3, 1);
  const items = [];
  let total = 0, advances = 0;
  // Owed today means a supplier with a balance in the books as they stand now. A party that was a supplier in
  // last year's Tally file and isn't one in this year's (Care Hygiene, 12 Oct 2026: three phone-bill ledgers now
  // kept as expenses, one supplier dropped; ₹9,171 in all) still has last year's bills in the entries, and
  // nothing in today's books says they are owed. Only applied when Tally gives supplier balances at all.
  const live = new Set();
  for (const l of ctx.ledgers || []) if (l && l.name && l.closing_balance != null && !l.history_only && ctx.cls(l.name) === 'creditor') live.add(keyOf(l.name));
  const kinds = creditorKinds(ctx);
  let other = 0;
  for (const p of sup.parties.values()) {
    if (live.size && !live.has(keyOf(p.name))) continue;
    advances += p.advance;
    if (!p.open.length) continue;
    const h = habitOf(p, sup.pool);
    const usual = h.p50 != null ? h.p50 : 30;
    const kind = kinds.get(keyOf(p.name)) || 'trade';
    for (const b of p.open) {
      if (b.amt < 1) continue;
      total += b.amt;
      if (kind !== 'trade') other += b.amt;
      items.push({ party: p.name, ref: b.ms == null ? 'Carried from last year' : (b.ref || null), amount: Math.round(b.amt * 100) / 100,
        bill_day: b.ms == null ? null : dayKey(b.ms), due_day: dayKey(b.ms == null ? fyStart : b.ms + usual * DAY), carried: b.ms == null, usual_days: usual, kind });
    }
  }
  // other: owed to commission agents, staff and family (in total, not overdue to suppliers).
  return { items, total: r0(total), advances: r0(advances), other: r0(other) };
}

/** wPct at 25/50/75 from one sort (same answers as three wPct calls). */
function wQuartiles(samples) {
  const s = samples.filter((x) => x.w > 0).sort((a, b) => a.v - b.v);
  const tot = s.reduce((t, x) => t + x.w, 0);
  if (!tot) return [null, null, null];
  const ps = [0.25, 0.5, 0.75], out = [];
  let acc = 0, j = 0;
  for (const x of s) { acc += x.w; while (j < 3 && acc >= ps[j] * tot) out[j++] = x.v; if (j === 3) break; }
  while (j < 3) out[j++] = s[s.length - 1].v;
  return out;
}
// Everyone's pool is shared by every customer without three payments of their own: sort it once, not three times each.
const _poolHabit = new WeakMap();
function habitOf(p, pool) {
  const own = p && p.samples.length >= 3 && p.samples.reduce((t, s) => t + s.w, 0) > 0;
  const s = own ? p.samples : pool;
  if (!s.length) return { p25: 30, p50: 45, p75: 75, own: false, n: 0 };
  let q = !own && _poolHabit.get(pool);
  if (!q || q.len !== pool.length) { q = { len: s.length, v: wQuartiles(s) }; if (!own) _poolHabit.set(pool, q); }
  return { p25: q.v[0], p50: q.v[1], p75: q.v[2], own, n: own ? p.samples.length : 0 };
}

/**
 * When the money for an invoice already `age` days old arrives, as a probability per day from now.
 * Kaplan-Meier over the customer's history (else everyone's), weighted by amount: paid invoices are events at
 * the days they took; invoices still open are "not paid yet at their age" (censored). Leaving the open ones out
 * would learn only from invoices that got paid and think customers faster than they are; an invoice past the
 * customer's usual day belongs to their slow tail, and the tail says how slow.
 * Returns { pmf: [[days, prob]...], unpaid: prob it isn't paid within anything seen } or null with too little history.
 */
function survivalFrom(paid, open, age, cutMs) {
  const items = [];
  // Paid on or after this age (day 0 = today: an invoice exactly as old as the customer's usual day is due now).
  // Still-open invoices are known unpaid up to the age they had yesterday (the cut), so they count from there.
  // Recent payments count more than old ones (half as much every HALF_LIFE days): customers who are slowing
  // down (or speeding up) show in the forecast within weeks, not at the end of the year.
  const wOf = (x) => x.w * (x.at != null && cutMs != null ? Math.pow(0.5, Math.max(0, cutMs - x.at) / DAY / HALF_LIFE) : 1);
  for (const x of paid) if (x.v >= age && x.w > 0) items.push({ t: x.v - age, w: wOf(x), e: 1 });
  for (const x of open) if (x.v >= age && x.w > 0) items.push({ t: x.v - age, w: x.w, e: 0 });
  if (items.filter((x) => x.e).length < 3) return null;
  items.sort((a, b) => a.t - b.t);
  let atRisk = items.reduce((t, x) => t + x.w, 0), S = 1;
  const pmf = [];
  for (let i = 0; i < items.length;) {
    const t = items[i].t;
    let d = 0, gone = 0;
    for (; i < items.length && items[i].t === t; i++) { gone += items[i].w; if (items[i].e) d += items[i].w; }
    if (d > 0 && atRisk > 0) { const p = S * d / atRisk; pmf.push([t, p]); S -= p; }
    atRisk -= gone;
  }
  const left = Math.max(0, S);
  // What's left is slower than any invoice seen paid (still open past the slowest one): not counted in 13 weeks.
  return { pmf, unpaid: left };
}
/**
 * Open invoices at the cut as censored samples: [{v: days, w: amount}]. The cut is the end of yesterday, so an
 * invoice open then is known unpaid only through yesterday's age (whether today's payment comes isn't seen yet).
 */
function openAges(p, cutMs) { return (p ? p.open : []).filter((x) => x.ms != null).map((x) => ({ v: Math.floor((cutMs - x.ms) / DAY), w: x.amt })); }
function arrival(p, habits, age, cutMs) {
  const memo = habits.memo || (habits.memo = new Map());
  if (p && p.samples.length >= 3) {
    const k = keyOf(p.name) + '|' + age;
    if (!memo.has(k)) memo.set(k, survivalFrom(p.samples, openAges(p, cutMs), age, cutMs));
    if (memo.get(k)) return memo.get(k);
  }
  if (!habits.poolOpen) { habits.poolOpen = []; for (const q of habits.parties.values()) habits.poolOpen.push(...openAges(q, cutMs)); }
  const k = '*|' + age;
  if (!memo.has(k)) memo.set(k, survivalFrom(habits.pool, habits.poolOpen, age, cutMs));
  return memo.get(k);
}
/** Days to wait at a probability (0.25 / 0.5 / 0.75 of the eventual money), Infinity if not reached. */
function arrivalPct(a, q) { let acc = 0; for (const [t, p] of a.pmf) { acc += p; if (acc >= q - 1e-9) return t; } return Infinity; }

/* ------------------------------------------------------------------ 3. recurring payments */

function monthKey(ms) { return new Date(ms).toISOString().slice(0, 7); }
function addMonths(k, n) { const [y, m] = k.split('-').map(Number); const t = y * 12 + m - 1 + n; return Math.floor(t / 12) + '-' + String(t % 12 + 1).padStart(2, '0'); }

/**
 * Accounts paid in at least 3 of the last 4 complete months, similar amounts, around the same day.
 * Suppliers, and anyone usually paid more than twice a month, follow the weekly pace instead: four Friday
 * payments a month are not a monthly bill.
 */
function recurringPayments(events, todayMs, exclude) {
  const thisMonth = monthKey(todayMs);
  const months = [1, 2, 3, 4].map((n) => addMonths(thisMonth, -n));
  const by = new Map();
  for (const e of events) {
    if (e.amount >= 0 || !e.ledger || e.ms > todayMs) continue;
    // GST has its own line in the forecast; TDS and other monthly taxes don't, so they count here.
    if (!(['running_costs', 'transfers_loans', 'other'].includes(e.category) || (e.category === 'tax' && A.NOT_GST.test(e.ledger)))) continue;
    const k = keyOf(e.ledger);
    if (exclude && exclude.has(k)) continue;
    const mk = monthKey(e.ms);
    if (!months.includes(mk) && mk !== thisMonth) continue;
    if (!by.has(k)) by.set(k, { ledger: e.ledger, category: e.category, months: new Map() });
    const m = by.get(k).months;
    if (!m.has(mk)) m.set(mk, { total: 0, days: [] });
    const x = m.get(mk); x.total += -e.amount; x.days.push({ d: new Date(e.ms).getUTCDate(), a: -e.amount });
  }
  const out = [];
  for (const x of by.values()) {
    const seen = months.filter((m) => x.months.has(m));
    if (seen.length < 3) continue;
    if (median(seen.map((m) => x.months.get(m).days.length)) > 2) continue;
    const totals = seen.map((m) => x.months.get(m).total);
    const med = median(totals);
    if (med < 1000) continue;
    const spread = Math.max(...totals.map((t) => Math.abs(t - med))) / med;
    if (spread > 0.35) continue;
    const mainDays = seen.map((m) => x.months.get(m).days.sort((a, b) => b.a - a.a)[0].d);
    const day = Math.round(median(mainDays));
    if (Math.max(...mainDays) - Math.min(...mainDays) > 8) continue;
    const paidThisMonth = x.months.has(thisMonth) ? x.months.get(thisMonth).total : 0;
    out.push({ ledger: x.ledger, category: x.category, amount: r0(med), day_of_month: day, months_seen: seen.length, paid_this_month: r0(paidThisMonth) });
  }
  return out.sort((a, b) => b.amount - a.amount);
}

/* ------------------------------------------------------------------ 5. pace */

/**
 * Median of the last 8 complete weeks (Mon–Sun) of a daily amount map, before `todayMs`, and how the money
 * falls across the week (share per weekday, Mon = 0), so payment days (suppliers paid on Fridays) land on them.
 */
function weeklyPace(amountByMs, todayMs) {
  const dow = (new Date(todayMs).getUTCDay() + 6) % 7;
  const weekStart = todayMs - dow * DAY;
  const weeks = [], byDow = new Array(7).fill(0);
  for (let w = 1; w <= 8; w++) {
    const from = weekStart - w * 7 * DAY, to = from + 7 * DAY;
    let t = 0;
    for (const [ms, a] of amountByMs) if (ms >= from && ms < to) { t += a; byDow[(new Date(ms).getUTCDay() + 6) % 7] += a; }
    weeks.push(t);
  }
  const tot = byDow.reduce((a, b) => a + b, 0);
  return { median: median(weeks), weeks, dowShare: tot > 0 ? byDow.map((x) => x / tot) : new Array(7).fill(1 / 7) };
}
const dowOf = (ms) => (new Date(ms).getUTCDay() + 6) % 7;

/* ------------------------------------------------------------------ 4–6. the forecast */

const SCEN = ['mid', 'low', 'high'];

/**
 * @param {object} ctx           booksEngine.prepare() context
 * @param {object} o
 * @param {number} o.asOfMs      forecast from this day (UTC midnight of the India date). Default: ctx.today.
 * @param {number} o.opening     cash at the end of the day before asOf (default: books cash today / history)
 * @param {Array}  [o.openItems] [{party, amt, ageDays}] open invoices; default: Tally bills (live) or FIFO (past)
 * @param {Array}  [o.promises]  [{party, amount, date}] promises to pay
 * @param {number} [o.collectionFactor] learned scale on customer money in (self-check)
 * @param {boolean}[o.useFuture] include entries already in the books for later dates (live only)
 */
function forecast(ctx, o) {
  const asOfMs = o.asOfMs;
  // Live, today's entries are already in the opening cash, so they are read too (o.todayCounted) and today's own
  // pace isn't added again. Reading only to yesterday counted a customer who paid today twice: in the cash and as
  // money still to come (23 Dec 2026).
  const cut = o.todayCounted ? asOfMs + DAY - 1 : asOfMs - 1, d0 = o.todayCounted ? 1 : 0;
  const rows = ctx.rows.filter((r) => r.dt.getTime() <= cut);
  const events = cashEvents(ctx, rows);
  const habits = customerHabits(ctx, cut);
  const f = o.collectionFactor || 1;
  const days = SCEN.reduce((m, s) => { m[s] = { in: new Array(HORIZON_DAYS).fill(0), out: new Array(HORIZON_DAYS).fill(0) }; return m; }, {});
  const parts = {};   // part -> mid total
  const partsDaily = {};   // part -> mid signed amount per day (o.trace: for backtests)
  const custIn = new Array(HORIZON_DAYS).fill(0);   // money in from customers (mid), for the self-check
  const put = (scen, dir, d, amt, part) => {
    const i = Math.round(d);
    if (i < 0 || i >= HORIZON_DAYS || !amt) return;
    days[scen][dir][i] += amt;
    if (scen === 'mid') {
      parts[part] = (parts[part] || 0) + (dir === 'in' ? amt : -amt);
      if (o.trace) (partsDaily[part] || (partsDaily[part] = new Array(HORIZON_DAYS).fill(0)))[i] += dir === 'in' ? amt : -amt;
      if (dir === 'in' && (part === 'customers_open' || part === 'customers_new' || part === 'promised')) custIn[i] += amt;
    }
  };
  const spread = (scen, dir, from, to, amt, part) => { const n = Math.max(1, to - from + 1); for (let d = from; d <= to; d++) put(scen, dir, d, amt / n, part); };

  // --- money in: open invoices, on each customer's own habit ---
  let open = o.openItems;
  if (!open) {
    open = [];
    for (const p of habits.parties.values()) for (const inv of p.open) open.push({ party: p.name, amt: inv.amt, ageDays: inv.ms == null ? 400 : Math.round((asOfMs - inv.ms) / DAY) });
  }
  // Entries already in the books for later dates (EMIs, post-dated cheques). A customer's or a supplier's settles
  // what is already open, so it takes the place of that much of their forecast, never on top of it.
  const known = o.useFuture ? futureEvents(ctx).filter((e) => e.ms > cut && e.ms >= asOfMs) : [];
  const openBy = new Map();
  for (const it of open) openBy.set(keyOf(it.party), (openBy.get(keyOf(it.party)) || 0) + num(it.amt));
  // Promises first: they take the customer's oldest open amount.
  const promisedBy = new Map();
  for (const pr of o.promises || []) {
    const due = Math.max(0, Math.round((dayMs(pr.date) - asOfMs) / DAY));
    if (!Number.isFinite(due) || due > HORIZON_DAYS) continue;
    // A promise whose day passed more than three days ago was broken, and nobody pays more than they owe.
    if (dayMs(pr.date) < asOfMs - 3 * DAY) continue;
    const amt = Math.min(num(pr.amount), openBy.has(keyOf(pr.party)) ? Math.max(0, openBy.get(keyOf(pr.party)) - (promisedBy.get(keyOf(pr.party)) || 0)) : 0);
    if (amt <= 0) continue;
    promisedBy.set(keyOf(pr.party), (promisedBy.get(keyOf(pr.party)) || 0) + amt);
    put('mid', 'in', due, amt, 'promised'); put('high', 'in', due, amt, 'promised'); put('low', 'in', due + 7, amt, 'promised');
  }
  for (const e of known) if (e.category === 'customers' && e.amount > 0 && e.party) promisedBy.set(keyOf(e.party), (promisedBy.get(keyOf(e.party)) || 0) + e.amount);
  const doubtful = { amount: 0, parties: new Map() };
  const customerRows = new Map();
  for (const it of open.slice().sort((a, b) => b.ageDays - a.ageDays)) {
    const k = keyOf(it.party);
    let amt = num(it.amt);
    const pr = promisedBy.get(k) || 0;
    if (pr > 0) { const use = Math.min(pr, amt); promisedBy.set(k, pr - use); amt -= use; }
    if (amt <= 0.5) continue;
    const h = habitOf(habits.parties.get(k), habits.pool);
    const cutoff = Math.max(180, 2 * (h.p75 || 0));
    if (it.ageDays > Math.min(365, cutoff)) { doubtful.amount += amt; doubtful.parties.set(it.party, (doubtful.parties.get(it.party) || 0) + amt); continue; }
    const a = amt * f;
    const c = customerRows.get(k) || { party: it.party, open: 0, expected_13w: 0, habit_days: h.p50, own_history: h.own, invoices: 0 };
    c.open += amt; c.invoices++;
    const arr = arrival(habits.parties.get(k), habits, Math.max(0, it.ageDays), cut);
    if (arr) {
      // Likely: the expected money, day by day. Cautious / hopeful: all of it at the 75th / 25th percentile day.
      for (const [t, pr] of arr.pmf) { put('mid', 'in', t, a * pr, 'customers_open'); if (t < HORIZON_DAYS) c.expected_13w += a * pr; }
      const lo = arrivalPct(arr, 0.75), hi = arrivalPct(arr, 0.25);
      if (lo < Infinity) put('low', 'in', lo, a, 'customers_open');
      if (hi < Infinity) put('high', 'in', hi, a, 'customers_open');
    } else {
      // Older than anything this business has been paid for: slow at best.
      spread('mid', 'in', 28, 90, a / 2, 'customers_open'); spread('high', 'in', 14, 60, a, 'customers_open');
      c.expected_13w += a / 2;
    }
    customerRows.set(k, c);
  }

  // --- money in: new sales, collected the way customers actually pay ---
  const salesByMs = new Map(), cashSalesByMs = new Map();
  for (const r of rows) {
    if (r.kind !== 'sales' && r.kind !== 'credit_note') continue;
    const ms = r.dt.getTime();
    // Sold for cash is collected that day; only what went on a customer's account waits.
    const cashPart = r.kind === 'sales' ? Math.min(r.total, Math.max(0, num(r.from_customers))) : 0;
    if (cashPart) cashSalesByMs.set(ms, (cashSalesByMs.get(ms) || 0) + cashPart);
    salesByMs.set(ms, (salesByMs.get(ms) || 0) + (r.kind === 'sales' ? r.total - cashPart : -r.total));
  }
  const cashSalesPace = weeklyPace(cashSalesByMs, asOfMs);
  const salesPace = weeklyPace(salesByMs, asOfMs);
  // New invoices are collected the way invoices have been: the same arrival curve, from day 0.
  const fresh = arrival(null, habits, 0, cut) || { pmf: [[20, 0.1], [35, 0.2], [45, 0.4], [60, 0.2], [90, 0.1]], unpaid: 0 };
  const q = [0.25, 0.5, 0.75].map((x) => arrivalPct(fresh, x));
  const lagScale = { mid: 1, low: 1.25, high: 0.85 }, salesScale = { mid: 1, low: 0.9, high: 1 };
  for (const s of SCEN) {
    const perDay = salesPace.median / 7 * salesScale[s] * f;
    for (let d = d0; d < HORIZON_DAYS; d++) for (const [t, pr] of fresh.pmf) put(s, 'in', d + Math.round(t * lagScale[s]), perDay * pr, 'customers_new');
    for (let d = d0; d < HORIZON_DAYS; d++) put(s, 'in', d, cashSalesPace.median * cashSalesPace.dowShare[dowOf(asOfMs + d * DAY)] * salesScale[s] * f, 'customers_new');
  }

  // --- money out: entries already in the books for later dates (EMIs entered ahead) ---
  // Every account on the entry, for its month: an EMI is principal and interest on one entry, and matching only the
  // two names joined together counted the EMI again as a monthly payment.
  const knownIn = new Set();
  for (const e of known) for (const k of e.keys || [keyOf(e.ledger)]) knownIn.add(k + '|' + monthKey(e.ms));
  for (const e of known) for (const s of SCEN) put(s, e.amount > 0 ? 'in' : 'out', Math.round((e.ms - asOfMs) / DAY), Math.abs(e.amount), 'known_ahead');

  // --- money out: recurring payments on their day ---
  const recurring = recurringPayments(events, cut);
  const recurringKeys = new Set(recurring.map((x) => keyOf(x.ledger)));
  const asOfDate = new Date(asOfMs);
  for (const rc of recurring) {
    for (let m = 0; m < 4; m++) {
      const y = asOfDate.getUTCFullYear(), mo = asOfDate.getUTCMonth() + m;
      const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
      const when = Date.UTC(y, mo, Math.min(rc.day_of_month, last));
      if (knownIn.has(keyOf(rc.ledger) + '|' + monthKey(when))) continue;
      let amt = rc.amount;
      if (m === 0) { amt = Math.max(0, rc.amount - rc.paid_this_month); if (when < asOfMs) { if (amt < 0.5 * rc.amount) continue; } }
      const d = Math.max(0, Math.round((when - asOfMs) / DAY));
      for (const s of SCEN) put(s, 'out', d, amt * (s === 'low' ? 1.05 : 1), 'recurring');
    }
  }

  // --- money out: suppliers, the way this business pays them ---
  // Open bills (rebuilt oldest-first per supplier) on each supplier's learned payment curve, and new purchases
  // at their recent pace on the same curve. Payments that don't go through a supplier account (bought for cash)
  // follow their own recent pace. With too little supplier history, all supplier payments follow the pace.
  const sup = partyHabits(ctx, cut, 'creditor');
  const supFresh = arrival(null, sup, 0, cut);
  const supByMs = new Map(), directByMs = new Map(), otherByMs = new Map();
  for (const e of events) {
    if (e.amount >= 0 || recurringKeys.has(keyOf(e.ledger))) continue;
    if (e.category === 'suppliers') { supByMs.set(e.ms, (supByMs.get(e.ms) || 0) - e.amount); if (ctx.cls(e.ledger) !== 'creditor') directByMs.set(e.ms, (directByMs.get(e.ms) || 0) - e.amount); }
    if (e.category === 'running_costs') otherByMs.set(e.ms, (otherByMs.get(e.ms) || 0) - e.amount);
  }
  const supPace = weeklyPace(supByMs, asOfMs), otherPace = weeklyPace(otherByMs, asOfMs);
  const purchByMs = new Map();
  for (const r of rows) {
    if (r.kind !== 'purchase' && r.kind !== 'debit_note') continue;
    const ms = r.dt.getTime();
    // Bought for cash is already in directPace.
    const cashPart = r.kind === 'purchase' ? Math.min(r.total, Math.max(0, num(r.to_suppliers))) : 0;
    purchByMs.set(ms, (purchByMs.get(ms) || 0) + (r.kind === 'purchase' ? r.total - cashPart : -r.total));
  }
  const purchPace = weeklyPace(purchByMs, asOfMs), directPace = weeklyPace(directByMs, asOfMs);
  // Two ways to forecast supplier payments, both computed; the self-check scores both on these books and the
  // live forecast uses whichever has predicted this business's supplier payments better (o.supplierMethod).
  const alt = { bills: SCEN.reduce((m, x) => { m[x] = new Array(HORIZON_DAYS).fill(0); return m; }, {}), pace: SCEN.reduce((m, x) => { m[x] = new Array(HORIZON_DAYS).fill(0); return m; }, {}) };
  const add = (method, scen, d, amt) => { const i = Math.round(d); if (i >= 0 && i < HORIZON_DAYS && amt) alt[method][scen][i] += amt; };
  let supOpen = 0, supUndated = 0;
  const billsOk = !!(supFresh && purchPace.median > 0);
  if (billsOk) {
    for (const p of sup.parties.values()) for (const b of p.open) {
      if (recurringKeys.has(keyOf(p.name))) continue;
      if (b.ms == null) { supUndated += b.amt; continue; }   // carried from last year, date unknown: left out, said
      const arr = arrival(p, sup, Math.max(0, Math.round((asOfMs - b.ms) / DAY)), cut);
      supOpen += b.amt;
      if (arr) {
        for (const [t, pr] of arr.pmf) add('bills', 'mid', t, b.amt * pr);
        const early = arrivalPct(arr, 0.25), late = arrivalPct(arr, 0.75);
        if (early < Infinity) add('bills', 'low', early, b.amt);
        if (late < Infinity) add('bills', 'high', late, b.amt);
      } else for (const x of SCEN) for (let d = 7; d <= 55; d++) add('bills', x, d, b.amt / 49);
    }
    for (const x of SCEN) {
      const perDay = purchPace.median / 7 * (x === 'low' ? 1.1 : x === 'high' ? 0.95 : 1);
      for (let d = d0; d < HORIZON_DAYS; d++) {
        for (const [t, pr] of supFresh.pmf) add('bills', x, d + t, perDay * pr);
        add('bills', x, d, directPace.median * directPace.dowShare[dowOf(asOfMs + d * DAY)]);
      }
    }
  }
  for (const x of SCEN) for (let d = d0; d < HORIZON_DAYS; d++) add('pace', x, d, supPace.median * supPace.dowShare[dowOf(asOfMs + d * DAY)] * (x === 'low' ? 1.1 : x === 'high' ? 0.95 : 1));
  const supMethod = o.supplierMethod === 'bills' && billsOk ? 'bills' : o.supplierMethod === 'pace' || !billsOk ? 'pace' : 'bills';
  const sf = o.supplierFactor || 1;
  // Nobody pays suppliers more than they are owed: the total by any day stops at what is open now plus what will be
  // bought by then. A few heavy weeks of clearing old dues, carried on for 13 weeks, had paid out over ₹1 Cr more
  // than could ever be owed (23 Dec 2026). What will be bought = everything credited to suppliers, on any
  // entry. One week's payments of slack: some are paid a little ahead.
  const credByMs = new Map();
  for (const r of rows) for (const l of r.lines) if (l.bucket === 'creditor' && l.amount > 0 && !recurringKeys.has(keyOf(l.ledger))) credByMs.set(r.dt.getTime(), (credByMs.get(r.dt.getTime()) || 0) + l.amount);
  const credPace = weeklyPace(credByMs, asOfMs), mean = (a) => a.reduce((t, x) => t + x, 0) / Math.max(1, a.length);
  const boughtDaily = Math.max(credPace.median, mean(credPace.weeks)) / 7;
  let owedNow = 0;
  for (const p of sup.parties.values()) if (!recurringKeys.has(keyOf(p.name))) for (const b of p.open) owedNow += b.amt;
  const capped = (daily, k) => {
    let paid = 0;
    return daily.map((amt, d) => { const can = Math.max(0, owedNow + boughtDaily * (d + 1) + directPace.median / 7 * (d + 7) + supPace.median - paid); const v = Math.min(amt * k, can); paid += v; return v; });
  };
  if (sup.parties.size) for (const m of ['bills', 'pace']) for (const x of SCEN) alt[m][x] = capped(alt[m][x], m === supMethod ? sf : 1);
  else for (const x of SCEN) alt[supMethod][x] = alt[supMethod][x].map((amt) => amt * sf);
  const supKnown = known.filter((e) => e.category === 'suppliers' && e.amount < 0).reduce((t, e) => t - e.amount, 0);
  if (supKnown > 0) for (const x of SCEN) { let left = supKnown; alt[supMethod][x] = alt[supMethod][x].map((amt) => { const use = Math.min(left, amt); left -= use; return amt - use; }); }
  for (const x of SCEN) alt[supMethod][x].forEach((amt, d) => put(x, 'out', d, amt, 'suppliers'));
  if (o.trace) for (const m of ['bills', 'pace']) partsDaily['suppliers_' + m] = alt[m].mid.map((v) => -v);
  const bySupplier = supMethod === 'bills';
  for (const x of SCEN) for (let d = d0; d < HORIZON_DAYS; d++) put(x, 'out', d, otherPace.median * otherPace.dowShare[dowOf(asOfMs + d * DAY)], 'running_costs');

  // --- money out: GST on the 20th: the books' estimate, calibrated by what was actually paid ---
  // A month's GST is paid the next month. Over the last three months, what went out as tax against what the
  // books estimated for the month before (input credit, the GST cash ledger and timing make them differ).
  const gstAll = (ctx.analytics || {}).gst_estimate || [];
  const gstRows = gstAll.filter((g) => g.month < monthKey(asOfMs));
  const lastGst = gstRows.slice(-1)[0];
  const taxPaidIn = (mk) => events.filter((e) => e.category === 'tax' && !A.NOT_GST.test(e.ledger || '') && e.amount < 0 && monthKey(e.ms) === mk).reduce((t, e) => t - e.amount, 0);
  let estSum = 0, paidSum = 0;
  for (let m = 1; m <= 3; m++) {
    const payMonth = addMonths(monthKey(asOfMs), -m), est = gstAll.find((g) => g.month === addMonths(payMonth, -1));
    if (!est) continue;
    estSum += Math.max(0, num(est.net_payable_estimate)); paidSum += taxPaidIn(payMonth);
  }
  // No GST out of these accounts for months that had GST to pay: it's paid from elsewhere (the overdraft, say),
  // so it isn't taken from cash here; it is still listed as due.
  let estMonths = 0;
  for (let m = 1; m <= 3; m++) { const est = gstAll.find((g) => g.month === addMonths(addMonths(monthKey(asOfMs), -m), -1)); if (est && num(est.net_payable_estimate) > 0) estMonths++; }
  const gstRatio = estSum > 0 && estMonths >= 2 ? Math.max(0, Math.min(1.5, paidSum / estSum)) : 1;
  const gstElsewhere = gstRatio < 0.1;
  const gstTypical = median(gstRows.slice(-3).map((g) => Math.max(0, num(g.net_payable_estimate)))) * gstRatio;
  const taxPaidThisMonth = taxPaidIn(monthKey(asOfMs));
  let gstNext = null;
  for (let m = 0; m < 4; m++) {
    const when = Date.UTC(asOfDate.getUTCFullYear(), asOfDate.getUTCMonth() + m, 20);
    if (when < asOfMs) continue;
    let amt = m === 0 && lastGst ? Math.max(0, num(lastGst.net_payable_estimate)) * gstRatio : gstTypical;
    if (m === 0) amt = Math.max(0, amt - taxPaidThisMonth);
    const bookEst = m === 0 && lastGst ? Math.max(0, num(lastGst.net_payable_estimate)) : median(gstRows.slice(-3).map((g) => Math.max(0, num(g.net_payable_estimate))));
    if (!gstNext && lastGst) gstNext = { month: m === 0 ? lastGst.month : addMonths(monthKey(when), -1), date: dayKey(when), amount: r0(gstElsewhere ? 0 : amt),
      books_estimate: r0(bookEst), paid_vs_estimate: Math.round(gstRatio * 100) / 100, paid_from_elsewhere: gstElsewhere };
    if (!gstElsewhere) for (const s of SCEN) put(s, 'out', Math.round((when - asOfMs) / DAY), amt, 'gst');
  }

  // --- roll up ---
  const opening = num(o.opening);
  const close = {};
  for (const s of SCEN) { let c = opening; close[s] = days[s].in.map((x, i) => (c += x - days[s].out[i])); }
  const weeks = [];
  for (let w = 0; w < WEEKS; w++) {
    const a = w * 7, b = a + 7;
    const sum = (arr) => arr.slice(a, b).reduce((t, x) => t + x, 0);
    weeks.push({ n: w + 1, from: dayKey(asOfMs + a * DAY), to: dayKey(asOfMs + (b - 1) * DAY),
      in: r0(sum(days.mid.in)), out: r0(sum(days.mid.out)), close: r0(close.mid[b - 1]), low: r0(close.low[b - 1]), high: r0(close.high[b - 1]) });
  }
  return {
    ...(o.trace ? { trace: { parts_daily: partsDaily, recurring_keys: [...recurringKeys] } } : {}),
    as_of: dayKey(asOfMs), opening: r0(opening), weeks,
    daily: { close: close.mid.map(r0), low: close.low.map(r0), high: close.high.map(r0) },
    parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, r0(v)])),
    customer_in_weeks: weeks.map((w, i) => r0(custIn.slice(i * 7, i * 7 + 7).reduce((t, x) => t + x, 0))),
    drivers: {
      customers: [...customerRows.values()].sort((a, b) => b.expected_13w - a.expected_13w).slice(0, 12)
        // The learned scale on collections (collectionFactor) can lift the expected money a little above the
        // invoices themselves; a customer can't be shown paying more than they owe.
        .map((c) => ({ party: c.party, open: r0(c.open), expected_13w: r0(Math.min(c.open, c.expected_13w)), habit_days: c.habit_days, own_history: c.own_history })),
      doubtful: { amount: r0(doubtful.amount), parties: [...doubtful.parties.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([party, amt]) => ({ party, amount: r0(amt) })) },
      recurring: recurring.slice(0, 12),
      known_ahead: known.slice(0, 12).map((e) => ({ date: e.day, amount: r0(e.amount), ledger: e.ledger, party: e.party })),
      pace: { sales_weekly: r0(salesPace.median), suppliers_weekly: r0(supPace.median), purchases_weekly: r0(purchPace.median), running_costs_weekly: r0(otherPace.median) },
      suppliers: { method: supMethod, by_supplier: bySupplier, open_bills: r0(supOpen), undated_left_out: r0(supUndated),
        pay_days: supFresh ? { p25: Number.isFinite(arrivalPct(supFresh, 0.25)) ? arrivalPct(supFresh, 0.25) : null, p50: Number.isFinite(arrivalPct(supFresh, 0.5)) ? arrivalPct(supFresh, 0.5) : null, p75: Number.isFinite(arrivalPct(supFresh, 0.75)) ? arrivalPct(supFresh, 0.75) : null } : null },
      collection_days: { p25: Number.isFinite(q[0]) ? q[0] : null, p50: Number.isFinite(q[1]) ? q[1] : null, p75: Number.isFinite(q[2]) ? q[2] : null, slower_than_seen_share: Math.round(fresh.unpaid * 100) / 100 },
      gst_next: gstNext
    }
  };
}

/* ------------------------------------------------------------------ 7. self-check */

/**
 * The model run as of every week of the last 12 (where the books reach back far enough), with only what was
 * known then: open invoices rebuilt oldest-first, no promises, no entries made ahead. Each run is scored on
 * what happened next at 1, 2, 4 and 8 weeks: money in from customers, and cash before loans, overdraft and
 * transfers (those fund the gaps the forecast shows; they aren't what it predicts).
 *  - collection_factor: if customers kept paying less (or more) than it expected, live customer money in is
 *    scaled by that ratio, shrunk toward 1 when there are few runs, bounded 0.6–1.3.
 *  - error_by_week: typical miss on cash per horizon, which sets the live range (likely ± 1.28 × typical miss,
 *    about an 8-in-10 range), so the band is as wide as the model has actually been wrong here.
 */
function selfCheck(ctx) {
  const pts = (((ctx.analytics || {}).cash_history) || {}).points || [];
  const none = { checks: [], collection_factor: 1, error_by_week: {}, runs: 0, supplier_method: 'bills', supplier_factor: 1, supplier_miss: null };
  if (pts.length < 98) return none;
  const cashAt = new Map(pts.map((p) => [p.date, num(p.cash)]));
  const todayMs = ctx.today.getTime(), firstMs = dayMs(pts[0].date);
  const events = cashEvents(ctx);
  const checks = [], errs = {}, supErr = { bills: 0, pace: 0 }, supPred = { bills: 0, pace: 0 }, supAct = { bills: 0, pace: 0 };
  let predIn = 0, actIn = 0, inRuns = 0;
  for (let back = 7; back <= 84; back += 7) {
    const asOfMs = todayMs - back * DAY;
    if (asOfMs - firstMs < 70 * DAY) break;   // needs ten weeks of history to learn from
    const prev = cashAt.get(dayKey(asOfMs - DAY));
    if (prev == null) continue;
    const fc = forecast(ctx, { asOfMs, opening: prev, trace: true });
    const recKeys = new Set(fc.trace.recurring_keys);
    const row = { as_of: fc.as_of };
    for (const h of [7, 14, 28, 56]) {
      if (asOfMs + h * DAY > todayMs) continue;
      const end = cashAt.get(dayKey(asOfMs + (h - 1) * DAY));
      if (end == null) continue;
      let fin = 0, cin = 0;
      const act = { suppliers: 0, running_costs: 0, tax: 0, other: 0 };
      for (const e of events) {
        if (e.ms < asOfMs || e.ms >= asOfMs + h * DAY) continue;
        if (e.category === 'transfers_loans' && !recKeys.has(keyOf(e.ledger))) fin += e.amount;
        else if (e.category === 'customers' && e.amount > 0) cin += e.amount;
        else if (e.category === 'suppliers') act.suppliers += e.amount;
        else if (e.category === 'tax') act.tax += e.amount;
        else if (e.category === 'running_costs' || recKeys.has(keyOf(e.ledger))) act.running_costs += e.amount;
        else act.other += e.amount;
      }
      const P = (k) => (fc.trace.parts_daily[k] || []).slice(0, h).reduce((t, x) => t + x, 0);
      const pIn = P('customers_open') + P('customers_new');
      if (h === 28 || h === 56) for (const m of ['bills', 'pace']) supErr[m] += Math.abs(P('suppliers_' + m) - act.suppliers);
      if (h === 28) for (const m of ['bills', 'pace']) { supPred[m] += -P('suppliers_' + m); supAct[m] += -act.suppliers; }
      // The cash miss with each supplier method (the run used bills when it could; swap in pace's payments).
      const usedBills = !!(fc.drivers.suppliers && fc.drivers.suppliers.method === 'bills');
      const errB = fc.daily.close[h - 1] - (end - fin);
      const errP = usedBills ? errB - P('suppliers_bills') + P('suppliers_pace') : errB;
      (errs[h] || (errs[h] = [])).push({ bills: errB, pace: errP });
      const err = errB;
      if (h === 28) { predIn += pIn; actIn += cin; inRuns++;
        Object.assign(row, { horizon_days: 28, predicted_cash: r0(fc.daily.close[27]), actual_cash: r0(end), loans_and_transfers: r0(fin), cash_error: r0(err), _errP: errP, _supP: P('suppliers_pace'), _supB: P('suppliers_bills'),
          predicted_customer_in: r0(pIn), actual_customer_in: r0(cin),
          // Each kind of money, predicted vs actual (signed: out is negative), to see where a miss comes from.
          by_kind: { suppliers: [r0(P('suppliers')), r0(act.suppliers)], running_costs: [r0(P('recurring') + P('running_costs')), r0(act.running_costs)],
            tax: [r0(P('gst')), r0(act.tax)], other: [0, r0(act.other)] } }); }
    }
    if (row.horizon_days) checks.push(row);
  }
  // Supplier payments: the way that predicted them better over these runs, 4 and 8 weeks out (bills by default
  // when tied or untested); and if even that way kept paying out more or less than it expected, the same
  // correction as for customers (shrunk toward 1 with few runs, bounded 0.7–1.3).
  const supplier_method = inRuns >= 3 && supErr.pace < 0.9 * supErr.bills ? 'pace' : 'bills';
  let supplier_factor = 1, supplier_raw = null;
  if (inRuns >= 2 && supPred[supplier_method] > 0) { const raw = supAct[supplier_method] / supPred[supplier_method]; supplier_raw = Math.round(raw * 100) / 100; supplier_factor = Math.max(0.7, Math.min(1.3, 1 + (raw - 1) * inRuns / (inRuns + 4))); }
  let factor = 1, collection_raw = null;
  if (inRuns >= 2 && predIn > 0) { const raw = actIn / predIn; collection_raw = Math.round(raw * 100) / 100; factor = Math.max(0.6, Math.min(1.3, 1 + (raw - 1) * inRuns / (inRuns + 4))); }
  const error_by_week = {};
  for (const [h, all] of Object.entries(errs)) {
    const a = all.map((x) => x[supplier_method]);
    if (a.length >= 3) error_by_week[Math.round(h / 7)] = { runs: a.length, typical_miss: r0(Math.sqrt(a.reduce((t, x) => t + x * x, 0) / a.length)), lean: r0(a.reduce((t, x) => t + x, 0) / a.length) };
  }
  for (const c of checks) {
    if (supplier_method === 'pace') { c.cash_error = r0(c._errP); c.predicted_cash = r0(c.actual_cash - c.loans_and_transfers + c._errP); c.by_kind.suppliers[0] = r0(c._supP); }
    delete c._errP; delete c._supP; delete c._supB;
  }
  return { checks, collection_factor: Math.round(factor * 100) / 100, collection_raw, supplier_raw, error_by_week, runs: checks.length, supplier_method, supplier_factor: Math.round(supplier_factor * 100) / 100,
    supplier_miss: inRuns ? { bills: r0(supErr.bills / inRuns), pace: r0(supErr.pace / inRuns) } : null };
}

/** The live range from the self-check's misses: ± 1.28 × typical miss, interpolated between measured weeks, grown with √time beyond. */
function bandFromErrors(byWeek, w) {
  const ks = Object.keys(byWeek).map(Number).sort((a, b) => a - b);
  if (ks.length < 2) return null;
  let s;
  if (w <= ks[0]) s = byWeek[ks[0]].typical_miss * Math.sqrt(w / ks[0]);
  else if (w >= ks[ks.length - 1]) s = byWeek[ks[ks.length - 1]].typical_miss * Math.sqrt(w / ks[ks.length - 1]);
  else { const i = ks.findIndex((k) => k >= w), a = ks[i - 1], b = ks[i]; s = byWeek[a].typical_miss + (byWeek[b].typical_miss - byWeek[a].typical_miss) * (w - a) / (b - a); }
  return 1.28 * s;
}

/**
 * Everything the app needs, live: movements history, the forecast (learned, self-checked), and what it used.
 * @param {object} ctx  booksEngine ctx
 * @param {object} [o]  { promises:[{party, amount, date}], openItems (default: rebuilt oldest-first), pastRuns (stored forecasts) }
 */
function build(ctx, o) {
  const opts = o || {};
  const todayMs = ctx.today.getTime();
  const cash = (ctx.analytics || {}).cash;
  if (!cash) return null;
  const check = selfCheck(ctx);
  // Today's open invoices are rebuilt oldest-first from the entries, the same way as in every self-check run,
  // so what the live forecast does is exactly what was scored on these books.
  const openItems = opts.openItems || null;
  const fc = forecast(ctx, { asOfMs: todayMs, opening: num(cash.total), openItems, promises: opts.promises || [], collectionFactor: check.collection_factor, supplierMethod: check.supplier_method, supplierFactor: check.supplier_factor, useFuture: true, todayCounted: true });
  // The range: as wide as this forecast has actually missed on these books (self-check), when it has enough runs.
  if (Object.keys(check.error_by_week).length >= 2) {
    fc.band_basis = 'past_misses';
    for (let d = 0; d < HORIZON_DAYS; d++) { const m = bandFromErrors(check.error_by_week, (d + 1) / 7); fc.daily.low[d] = r0(fc.daily.close[d] - m); fc.daily.high[d] = r0(fc.daily.close[d] + m); }
    for (const w of fc.weeks) { const m = bandFromErrors(check.error_by_week, w.n); w.low = r0(w.close - m); w.high = r0(w.close + m); }
  } else fc.band_basis = 'customer_spread';
  const hist = positionHistory(ctx);
  const notes = [];
  const nice = (iso) => { const [y, m, d] = String(iso).split('-').map(Number); return d + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]; };
  // What they actually paid against what it expected, and how far the forecast is moved: only part of the way
  // with few weeks, never past 60–130%. "Customers paid 130%" read as fact when they had paid 3.5 times (1 Nov 2026).
  const notTally = /^(zoho|odoo)$/.test(String((ctx.book && ctx.book.source) || ''));
  const scaled = (raw, f, who, what) => factorNote(notTally ? raw : null, f, check.runs, who, what);   // Tally wording unchanged
  if (Math.abs(check.collection_factor - 1) >= 0.03) notes.push(`Run on each of the last ${check.runs} weeks and checked against what happened, ` + scaled(check.collection_raw, check.collection_factor, 'customers paid', 'money in from customers'));
  const m4 = check.error_by_week[4];
  if (m4) notes.push(`Four weeks out it has typically been off by ₹${m4.typical_miss.toLocaleString('en-IN')} on your cash (before loans and overdraft), so the range shown is that wide.`);
  if (fc.drivers.doubtful.amount) notes.push(`₹${fc.drivers.doubtful.amount.toLocaleString('en-IN')} owed for more than six months (or far longer than that customer usually takes) is left out.`);
  const g = fc.drivers.gst_next;
  if (g && g.paid_from_elsewhere) notes.push(`GST: your books show about ₹${g.books_estimate.toLocaleString('en-IN')} due on ${nice(g.date)}, but for the last three months no GST went out of the accounts counted as cash here (it was paid from somewhere else, such as your overdraft), so it isn’t taken from this forecast.`);
  else if (g && g.paid_vs_estimate !== 1) notes.push(`GST: you’ve actually paid about ${Math.round(g.paid_vs_estimate * 100)}% of what your books estimated in recent months, so ₹${g.amount.toLocaleString('en-IN')} is expected on ${nice(g.date)}.`);
  if (Math.abs((check.supplier_factor || 1) - 1) >= 0.03) notes.push('On those weeks ' + scaled(check.supplier_raw, check.supplier_factor, 'you paid suppliers', 'supplier payments'));
  if (check.supplier_miss) notes.push(check.supplier_method === 'pace'
    ? `Supplier payments follow your recent weekly pace: on your last ${check.runs} weeks that predicted them better than bill-by-bill timing.`
    : `Supplier payments follow each supplier’s open bills and how quickly you usually pay them: on your last ${check.runs} weeks that predicted them better than a weekly average.`);
  if (fc.weeks.length > 8) notes.push('Weeks 9 to 13 go further out than any past forecast could be checked, so read them as a direction, not a figure.');
  notes.push('Loan drawdowns, overdraft movements and transfers are left out unless they repeat monthly or are already entered for a later date.');
  return { version: 2, ...fc, history: hist ? hist.weeks : [], receivables_today: hist ? hist.receivables_today : null, payables_today: hist ? hist.payables_today : null,
    self_check: check, notes, accuracy: accuracyFromRuns(opts.pastRuns || [], (ctx.analytics.cash_history || {}).points || [], loanMoves(ctx, fc)) };
}

/** One sentence on a self-check correction: what was actually paid against what was expected, and how far the forecast moves. */
function factorNote(raw, f, runs, who, what) {
  const is = /payments$/.test(what) ? 'are' : 'is';   // "supplier payments are", "money in from customers is"
  return (raw == null || Math.abs(raw - f) < 0.03)
    ? `${who} ${Math.round(f * 100)}% of what it expected, so ${what} ${is} scaled to match.`
    : `${who} ${Math.round(raw * 100)}% of what it expected; ${what} ${is} scaled to ${Math.round(f * 100)}%, moved only part of the way on ${runs} weeks and never past 60–130%.`;
}

/** Loan, capital and transfer money by date, less what the forecast does count (a repayment that repeats monthly). */
function loanMoves(ctx, fc) {
  const rec = new Set(((fc.drivers || {}).recurring || []).map((x) => keyOf(x.ledger)));
  return cashEvents(ctx).filter((e) => e.category === 'transfers_loans' && !rec.has(keyOf(e.ledger)));
}

/**
 * How stored forecasts (forecast_runs) did once their dates passed: for each past run, predicted vs actual cash
 * 7 and 28 days on. The record the forecast earns its trust from.
 */
function accuracyFromRuns(runs, points, loans) {
  const cashAt = new Map(points.map((p) => [p.date, num(p.cash)]));
  const out = [];
  for (const run of runs) {
    const daily = run && run.daily_close;
    if (!Array.isArray(daily) || !run.run_date) continue;
    for (const h of [7, 28]) {
      const target = dayKey(dayMs(run.run_date) + (h - 1) * DAY);
      if (!cashAt.has(target) || daily[h - 1] == null) continue;
      // Loans and transfers in between aren't what a forecast predicts (it leaves them out), so they aren't its miss.
      const start = dayMs(run.run_date), fin = (loans || []).reduce((t, e) => t + (e.ms >= start && e.ms < start + h * DAY ? e.amount : 0), 0);
      const row = { run_date: run.run_date, horizon_days: h, predicted: r0(daily[h - 1]), actual: r0(cashAt.get(target)), error: r0(daily[h - 1] - (cashAt.get(target) - fin)) };
      if (Math.abs(fin) >= 1) row.loans_and_transfers = r0(fin);
      out.push(row);
    }
  }
  return out.slice(-20);
}

module.exports = { build, factorNote, accuracyFromRuns, supplierOpenItems, creditorKinds, creditorKindOf, NON_TRADE_LABEL,partyBalancesToday, sinceOpening, cashEvents, futureEvents, positionHistory, customerHabits, partyHabits, habitOf, survivalFrom, recurringPayments, weeklyPace, forecast, selfCheck, bandFromErrors, wPct, CATEGORY_LABEL, HORIZON_DAYS };
