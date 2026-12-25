/**
 * _lib/billTieOut.js
 * Customers' open bills, lined up with what their ledger says they owe (2026-10-04).
 *
 * Tally's bill-wise list and the customer's ledger balance should agree. On Care Hygiene they didn't for 67
 * of 194 customers (₹59 L): Agastya Corporation owes ₹13.55 L by its ledger with no open bill at all (so it
 * was missing from Receivables), while S.S.D Surgical showed ₹9.79 L of bills against a ledger of ₹12 (paid
 * bills never knocked off, which Margyn would have chased). The ledger balance is Tally's own figure for
 * what the customer owes; the bills only split it up. So, per customer:
 *   - bills and ledger agree (within ₹1): the bills, untouched;
 *   - more billed than owed: payments settle the oldest bills first, so the oldest are set aside until the
 *     bills add up to the ledger (the last one kept may be partly paid);
 *   - more owed than billed: the difference is added from the customer's own entries, oldest-first matching
 *     (what's left is their newest invoices), marked `from_entries`; a balance older than this year's entries
 *     comes in as "Carried from last year".
 * Suppliers the same (tieSuppliers); where Tally doesn't keep their bills at all, every one is rebuilt from the
 * entries (cashFlowModel.supplierOpenItems). A customer whose ledger can't be read keeps its bills.
 * Pure. CommonJS, zero-npm.
 */

const CF = require('./cashFlowModel');

const DAY = 86400000;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const keyOf = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').replace(/&#(1[03]|x0?[ad]);/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (d) => { if (!d) return NaN; const s = String(d); const iso = /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s.slice(0, 10); return Date.parse(iso + 'T00:00:00Z'); };

/**
 * ctx: a booksEngine ctx (prepare()). Returns { bills, summary } where bills is ctx.bills with receivables
 * tied out, and summary says what moved: { tied, trimmed: {parties, amount}, added: {parties, amount} }.
 */
function tieReceivables(ctx) {
  const bills = ctx.bills || [];
  const todayMs = (ctx.today instanceof Date ? ctx.today : new Date(ctx.today)).getTime();
  const bal = CF.partyBalancesToday(ctx);
  const habits = CF.partyHabits(ctx, Infinity, 'debtor');
  // Typical credit period from bills that carry a due date (due − bill date), for the rows added from entries.
  const credits = bills.filter((b) => b.direction !== 'payable' && !b.advance).map((b) => (dayMs(b.due_date) - dayMs(b.bill_date)) / DAY).filter((d) => Number.isFinite(d) && d >= 0 && d < 400).sort((a, b) => a - b);
  const creditDays = credits.length ? Math.round(credits[Math.floor(credits.length / 2)]) : 0;
  const fy = new Date(todayMs); const fyStart = Date.UTC(fy.getUTCMonth() >= 3 ? fy.getUTCFullYear() : fy.getUTCFullYear() - 1, 3, 1);

  const byParty = new Map();
  for (const b of bills) {
    if (b.direction === 'payable' || b.advance) continue;
    const k = keyOf(b.party_name);
    if (!byParty.has(k)) byParty.set(k, []);
    byParty.get(k).push(b);
  }
  const drop = new Set(), changed = new Map(), extra = [];
  const summary = { tied: 0, trimmed: { parties: 0, amount: 0 }, added: { parties: 0, amount: 0 } };
  const keys = new Set([...byParty.keys(), ...[...bal.entries()].filter(([, p]) => p.bucket === 'debtor').map(([k]) => k)]);
  for (const k of keys) {
    const p = bal.get(k);
    if (!p || p.bucket !== 'debtor' || p.balance == null) continue;   // ledger unknown: keep the bills
    const owed = Math.max(0, p.balance);
    const list = byParty.get(k) || [];
    const billed = list.reduce((a, b) => a + Math.abs(num(b.closing_balance)), 0);
    // Within ₹1: the bills as they are. (Until 12 Oct 2026 anything within 1% was left alone, which showed four
    // Care Hygiene customers ₹1,414 above their ledgers; the ledger is what they owe.)
    if (Math.abs(billed - owed) <= 1) { if (owed >= 1) summary.tied++; continue; }
    if (billed > owed) {
      // Newest bills first: keep them until the ledger amount is covered; older ones were paid.
      const sorted = list.slice().sort((a, b) => (dayMs(b.bill_date) || 0) - (dayMs(a.bill_date) || 0));
      let left = owed;
      for (const b of sorted) {
        const amt = Math.abs(num(b.closing_balance));
        if (left >= amt - 0.5) { left -= amt; continue; }
        if (left >= 1) { changed.set(b, left); left = 0; }
        else drop.add(b);
      }
      summary.trimmed.parties++; summary.trimmed.amount += billed - owed;
    } else {
      // Owed but not in bills: the customer's newest open amounts from their entries, up to the gap.
      let gap = owed - billed;
      const open = ((habits.parties.get(k) || {}).open || []).slice().sort((a, b) => (b.ms == null ? -Infinity : b.ms) - (a.ms == null ? -Infinity : a.ms));
      for (const o of open) {
        if (gap < 1) break;
        const amt = Math.min(gap, o.amt);
        const billMs = o.ms == null ? fyStart : o.ms;
        extra.push({ direction: 'receivable', party_name: p.name, bill_ref: o.ms == null ? 'Carried from last year' : (o.ref ? String(o.ref) : 'From entries'), bill_date: o.ms == null ? null : isoDay(billMs),
          due_date: isoDay(billMs + creditDays * DAY), closing_balance: Math.round(amt * 100) / 100, overdue_days: Math.max(0, Math.round((todayMs - billMs - creditDays * DAY) / DAY)), advance: false, from_entries: true });
        gap -= amt;
      }
      if (gap >= 1) extra.push({ direction: 'receivable', party_name: p.name, bill_ref: 'Carried from last year', bill_date: null, due_date: isoDay(fyStart),
        closing_balance: Math.round(gap * 100) / 100, overdue_days: Math.max(0, Math.round((todayMs - fyStart) / DAY)), advance: false, from_entries: true });
      summary.added.parties++; summary.added.amount += owed - billed;
    }
  }
  const out = [];
  for (const b of bills) {
    if (drop.has(b)) continue;
    out.push(changed.has(b) ? Object.assign({}, b, { closing_balance: Math.sign(num(b.closing_balance) || 1) * changed.get(b), part_paid: true }) : b);
  }
  summary.trimmed.amount = Math.round(summary.trimmed.amount); summary.added.amount = Math.round(summary.added.amount);
  return { bills: out.concat(extra), summary };
}

/**
 * Bills that point the wrong way for a customer or supplier whose own ledger says otherwise (2026-10-11).
 *
 * calibrateBills (tallyBills.js) decides whether Tally's signs are backwards for the WHOLE company, by a vote of
 * the bills against the sales/purchase vouchers. The vote needs at least 3 bills and can be outweighed by a few
 * big on-account amounts, so on a small company a customer's one real invoice could be labelled a payable,
 * treated as an advance and rebuilt from the voucher: right amount, but the voucher number as its reference and
 * the invoice date as its due date (a Chase message then says "invoice 2 ... 9 days overdue" instead of
 * "TEST-001 ... 3 days overdue").
 *
 * The party's own balance settles it. For a customer who owes X, with no bill of their own that points the right
 * way, if their bills labelled the other way add up to X, those ARE the open bills, signed backwards: point them
 * the right way. Suppliers the same, with what we owe. Parties whose normal bills exist are never touched, so a
 * company that already reads correctly (hundreds of bills, signs voted right) changes by nothing. A customer
 * with a credit balance owes nothing (owed 0), so a genuine overpayment is never turned into a receivable.
 * Returns { bills, rescued: number of bills turned round }.
 */
function rescueMisSigned(ctx) {
  const bills = ctx.bills || [];
  const bal = CF.partyBalancesToday(ctx);
  const byParty = new Map();
  for (const b of bills) {
    const k = keyOf(b.party_name);
    if (!byParty.has(k)) byParty.set(k, []);
    byParty.get(k).push(b);
  }
  const turn = new Map();   // bill -> direction it should have
  for (const [k, list] of byParty) {
    const p = bal.get(k);
    if (!p || p.balance == null || (p.bucket !== 'debtor' && p.bucket !== 'creditor')) continue;
    const customer = p.bucket === 'debtor';
    const owed = Math.max(0, customer ? p.balance : -p.balance);
    if (owed < 1) continue;
    const right = customer ? 'receivable' : 'payable';
    const isRight = (b) => (b.direction === 'payable') === (right === 'payable') && !b.advance;
    if (list.some(isRight)) continue;                              // this party already has bills pointing the right way
    const wrong = list.filter((b) => !isRight(b));
    const sum = wrong.reduce((a, b) => a + Math.abs(num(b.closing_balance)), 0);
    if (!wrong.length || Math.abs(sum - owed) > Math.max(1, 0.01 * owed)) continue;
    for (const b of wrong) turn.set(b, right);
  }
  if (!turn.size) return { bills, rescued: 0 };
  return { bills: bills.map((b) => (turn.has(b) ? Object.assign({}, b, { direction: turn.get(b), advance: false, turned: true }) : b)), rescued: turn.size };
}

/**
 * Per party, Tally's open bills against the ledger balance, for the parties that don't tie (the books health check
 * and the completeness panel). direction 'receivable' (customers) or 'payable' (suppliers). Reads the bills as Tally
 * lists them (ctx.billsAsInTally), not the tied-out ones. Same tolerance as tieReceivables: within ₹1 or 1% ties.
 * Returns { tied, gaps: [{ key, party, billed, ledger, diff (billed − ledger), bills, oldest_days }] } biggest first.
 */
/**
 * Every customer and supplier as Margyn shows them, against that party's own ledger balance in Tally
 * (2026-10-11). The check behind "is each receivable right?": run on every load, counted and listed, so a
 * difference is seen by Margyn before the owner sees it. `supplierItems` = cashFlowModel.supplierOpenItems(ctx).items
 * when suppliers are rebuilt from their ledgers, else the payable bills are used.
 * Returns { customers, suppliers }: each { parties, exact, differ, shown, ledger, top:[{party, shown, ledger, diff}] }.
 */
function shownVsLedger(ctx, supplierItems) {
  const bal = CF.partyBalancesToday(ctx);
  const side = (pay) => {
    const shown = new Map();
    const add = (name, amt) => { const k = keyOf(name); const g = shown.get(k) || { party: name, amt: 0 }; g.amt += amt; shown.set(k, g); };
    if (pay && Array.isArray(supplierItems)) for (const it of supplierItems) add(it.party, num(it.amount));
    else for (const b of ctx.bills || []) { if ((b.direction === 'payable') !== pay || b.advance) continue; add(b.party_name, Math.abs(num(b.closing_balance))); }
    const out = { parties: 0, exact: 0, differ: 0, no_ledger_balance: 0, shown: 0, ledger: 0, top: [] };
    const seen = new Set();
    for (const [k, g] of shown) {
      seen.add(k);
      if (g.amt < 1) continue;
      out.parties++; out.shown += g.amt;
      const p = bal.get(k);
      if (!p || p.balance == null) { out.no_ledger_balance++; continue; }
      const owed = Math.max(0, pay ? -p.balance : p.balance);
      out.ledger += owed;
      if (Math.abs(owed - g.amt) <= 1) out.exact++; else { out.differ++; out.top.push({ party: g.party, shown: Math.round(g.amt), ledger: Math.round(owed), diff: Math.round(g.amt - owed) }); }
    }
    // Owed per the ledger but not shown at all.
    for (const [k, p] of bal) {
      if (seen.has(k) || p.balance == null || p.bucket !== (pay ? 'creditor' : 'debtor')) continue;
      const owed = Math.max(0, pay ? -p.balance : p.balance);
      if (owed < 1) continue;
      out.parties++; out.differ++; out.ledger += owed;
      out.top.push({ party: p.name, shown: 0, ledger: Math.round(owed), diff: -Math.round(owed) });
    }
    out.top.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
    out.difference = Math.round(out.top.reduce((t, x) => t + Math.abs(x.diff), 0));
    out.top = out.top.slice(0, 12);
    out.shown = Math.round(out.shown); out.ledger = Math.round(out.ledger);
    return out;
  };
  return { customers: side(false), suppliers: side(true) };
}

function partyGaps(ctx, direction) {
  const pay = direction === 'payable';
  const todayMs = (ctx.today instanceof Date ? ctx.today : new Date(ctx.today)).getTime();
  const bal = CF.partyBalancesToday(ctx);
  const by = new Map();
  for (const b of ctx.billsAsInTally || ctx.bills || []) {
    if ((b.direction === 'payable') !== pay || b.advance) continue;
    const k = keyOf(b.party_name);
    const g = by.get(k) || { billed: 0, bills: 0, oldest: null };
    g.billed += Math.abs(num(b.closing_balance)); g.bills++;
    const ms = dayMs(b.bill_date);
    if (Number.isFinite(ms) && (g.oldest == null || ms < g.oldest)) g.oldest = ms;
    by.set(k, g);
  }
  let tied = 0;
  const gaps = [];
  for (const [k, p] of bal) {
    if (p.bucket !== (pay ? 'creditor' : 'debtor') || p.balance == null) continue;
    const owed = Math.max(0, pay ? -p.balance : p.balance);
    const g = by.get(k) || { billed: 0, bills: 0, oldest: null };
    if (owed < 1 && g.billed < 1) continue;
    if (Math.abs(g.billed - owed) <= Math.max(1, 0.01 * Math.max(owed, g.billed))) { tied++; continue; }
    gaps.push({ key: k, party: p.name, billed: Math.round(g.billed), ledger: Math.round(owed), diff: Math.round(g.billed - owed), bills: g.bills,
      oldest_days: g.oldest == null ? null : Math.max(0, Math.round((todayMs - g.oldest) / DAY)) });
  }
  gaps.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
  return { tied, gaps };
}

/**
 * What is owed both ways, in analytics.working_capital, from the same figures every page shows: customers' bills
 * lined up with their ledgers, suppliers rebuilt from theirs where Tally doesn't keep their bills, money paid ahead
 * from the customer ledgers in credit. Days to get paid and each customer's row follow. This used to be done for the
 * Margin page only, so chat and WhatsApp quoted a longer "days to get paid" than the page did (23 Dec 2026).
 * Safe to run twice on the same analytics.
 */
/**
 * Suppliers Tally does keep bill by bill, against their ledgers (23 Dec 2026). A supplier whose bills add up to the
 * ledger keeps them; one whose don't (money paid or a purchase entered without a bill reference) is rebuilt from the
 * entries, oldest bills paid first. Before this the bill list was taken as it was, so what you owe could miss a
 * supplier altogether. Returns { bills, summary: { tied, rebuilt, before, after } }.
 */
function tieSuppliers(ctx) {
  const bills = ctx.bills || [], by = new Map(), summary = { tied: 0, rebuilt: 0, before: 0, after: 0 };
  const today = (ctx.today instanceof Date ? ctx.today : new Date(ctx.today)).getTime();
  for (const b of bills) if (b.direction === 'payable' && !b.advance) by.set(keyOf(b.party_name), (by.get(keyOf(b.party_name)) || 0) + Math.abs(num(b.closing_balance)));
  const redo = new Map();
  for (const [k, p] of CF.partyBalancesToday(ctx)) {
    if (p.bucket !== 'creditor' || p.balance == null) continue;
    const owed = Math.max(0, -p.balance), billed = by.get(k) || 0;
    if (Math.abs(owed - billed) <= 1) { if (owed >= 1) summary.tied++; continue; }
    redo.set(k, { name: p.name, owed }); summary.rebuilt++; summary.before += billed; summary.after += owed;
  }
  if (!redo.size) return { bills, summary };
  const d = new Date(today), fy = isoDay(Date.UTC(d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1, 3, 1));
  const open = new Map();
  for (const it of CF.supplierOpenItems(ctx).items) { const k = keyOf(it.party); if (redo.has(k)) { if (!open.has(k)) open.set(k, []); open.get(k).push(it); } }
  const extra = [];
  const add = (party, ref, day, due, amt) => { if (amt >= 0.5) extra.push({ direction: 'payable', party_name: party, bill_ref: ref || 'From entries', bill_date: day, due_date: due, closing_balance: Math.round(amt * 100) / 100,
    overdue_days: Math.max(0, Math.round((today - dayMs(due)) / DAY)), advance: false, from_entries: true }); };
  for (const [k, g] of redo) {
    let left = g.owed;   // never more, never less than the ledger; newest purchases first
    for (const it of (open.get(k) || []).slice().sort((a, b) => String(b.bill_day || '').localeCompare(String(a.bill_day || '')))) {
      const amt = Math.min(left, it.amount);
      add(g.name, it.ref, it.bill_day, it.due_day, amt); left -= amt;
    }
    if (left >= 1) add(g.name, 'Carried from last year', null, fy, left);
  }
  return { bills: bills.filter((b) => b.direction !== 'payable' || b.advance || !redo.has(keyOf(b.party_name))).concat(extra), summary };
}

function tieWorkingCapital(ctx) {
  const out = ctx.analytics;
  const wc = out && out.working_capital;
  if (!wc) return;
  const r2 = (n) => Math.round(n * 100) / 100;
  if (wc.suppliers_tracked_billwise === false) {
    if (ctx._supOpen === undefined) ctx._supOpen = CF.supplierOpenItems(ctx);
    const led = ctx._supOpen;
    if (wc.payables_billwise === undefined) wc.payables_billwise = wc.payables;
    Object.assign(wc, { payables: led.total, supplier_advances: led.advances, payables_basis: 'supplier_ledgers' });
  } else if ((ctx.supplierTie && ctx.supplierTie.rebuilt) || ctx.billsTurned) {
    if (wc.payables_billwise === undefined) wc.payables_billwise = wc.payables;
    const was = num(wc.payables), pay = r2(ctx.bills.filter((b) => b.direction === 'payable' && !b.advance).reduce((a, b) => a + Math.abs(num(b.closing_balance)), 0));
    if (wc.dpo_days != null && was > 0) {
      const dpo = r2(wc.dpo_days * pay / was);
      if (wc.cash_conversion_days != null) wc.cash_conversion_days = r2(wc.cash_conversion_days + wc.dpo_days - dpo);
      wc.dpo_days = dpo;
    }
    Object.assign(wc, { payables: pay, payables_basis: 'bills_tied_to_ledgers' });
  }
  const t = ctx.billTie;
  const tied = t && (t.trimmed.parties || t.added.parties);
  // billsTurned: bills read on the wrong side were put right (rescueMisSigned). The totals were added up before that, so on
  // a small set of books the list said ₹5,000 was owed and the total above it said ₹0 (23 Dec 2026).
  if (tied || ctx.billsTurned || ctx.bills.some((b) => b.usual_days != null)) {
    const recvB = ctx.bills.filter((b) => b.direction !== 'payable' && !b.advance);
    const sum = (xs) => xs.reduce((a, b) => a + Math.abs(num(b.closing_balance)), 0);
    if (wc.receivables_billwise === undefined) wc.receivables_billwise = wc.receivables;
    Object.assign(wc, { receivables: r2(sum(recvB)), receivables_overdue: r2(sum(recvB.filter((b) => num(b.overdue_days) > 0))), ...(tied ? { receivables_basis: 'bills_tied_to_ledgers', bill_tie: t } : {}) });
    require('./tallyAnalytics').applyTiedReceivables(out, recvB);
  }
  let adv = 0, known = 0;
  for (const p of CF.partyBalancesToday(ctx).values()) { if (p.bucket !== 'debtor' || p.balance == null) continue; known++; if (p.balance < -0.5) adv += -p.balance; }
  if (known) { if (wc.customer_advances_billwise === undefined) wc.customer_advances_billwise = wc.customer_advances; wc.customer_advances = r2(adv); }
}

module.exports = { tieSuppliers, tieWorkingCapital, shownVsLedger, tieReceivables, partyGaps, rescueMisSigned };
