/**
 * _lib/booksEngine.js
 * Answers questions from a business's Tally books: every sale, purchase,
 * receipt, payment, expense line and stock line the agent has synced.
 *
 * Why this exists (2026-10-02): Margyn used to see a ten-line summary of the
 * books and was told never to recompute. So "what were my sales this year"
 * came back as the last-30-days figure (₹1.18 Cr instead of ₹14.5 Cr),
 * "top margin products" came back as "not available", and a ₹1.32 Cr
 * receivable was read out as ₹1.3 L. This engine gives the model questions
 * it can ask instead: totals for any period, breakdowns by month, customer,
 * vendor, ledger, item or branch, one customer's whole story, product
 * margins, who owes what, cash and loans, and what deserves attention.
 *
 * Rules that keep it honest:
 *  - All arithmetic is here, in plain JS. The model only picks the question
 *    and narrates the answer.
 *  - Counting matches the Margin page exactly: the same ledger classification,
 *    the same implied sales line for item invoices, the same non-accounting
 *    exclusions, the same bill calibration (it reuses tallyAnalytics).
 *  - Money leaves here already written the Indian way ("₹1.32 Cr",
 *    "₹41.2 L", "₹45,300"), so the model never converts units.
 *  - Every answer says what period it covers and what the books don't have
 *    (only the synced financial year, an unfinished month).
 *
 * Pure: takes the rows _lib/tallyData.js loads, returns plain objects.
 * CommonJS, zero-npm.
 */

const A = require('./tallyAnalytics');
const { calibrateBills } = require('./tallyBills');

const DAY = 86400000;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const nameKey = A.nameKey;

/* ---------------- words for money, dates, shares ---------------- */


/** The books system's own name for owner-facing text (Tally, Zoho Books, Odoo). */
const SRC = (ctx) => (ctx && (ctx.source_name || (ctx.book && ctx.book.source_name))) || 'Tally';
/** "Tally books", "Odoo books", but "Zoho Books" (already a name for books). */
const BOOKS = (ctx) => (/books$/i.test(SRC(ctx)) ? SRC(ctx) : SRC(ctx) + ' books');

function trimZeros(s) { return s.includes('.') ? s.replace(/\.?0+$/, '') : s; }
/** ₹14.52 Cr, ₹41.2 L, ₹4.12 L, ₹45,300. Never a bare digit string the model could misread. */
function inr(n) {
  const v = Math.round(num(n));
  const a = Math.abs(v), sign = v < 0 ? '-' : '';
  if (a >= 1e7) return sign + '₹' + trimZeros((a / 1e7).toFixed(2)) + ' Cr';
  if (a >= 1e5) return sign + '₹' + trimZeros((a / 1e5).toFixed(a >= 1e6 ? 1 : 2)) + ' L';
  return sign + '₹' + a.toLocaleString('en-IN');
}
const pctOf = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const pctStr = (p) => (p == null ? 'n/a' : (Math.round(p * 10) / 10) + '%');
function dayStr(d, withYear) {
  if (!d) return null;
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.getUTCDate() + ' ' + MON[dt.getUTCMonth()] + (withYear ? ' ' + dt.getUTCFullYear() : '');
}
const monthLabel = (k) => { const [y, m] = String(k).split('-'); return MON[(+m || 1) - 1] + ' ' + y; };
const isoDay = (dt) => dt.toISOString().slice(0, 10);
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
/**
 * How a person says a party's name: "SUN PHARMA LABORATORIES LTD" -> "Sun Pharma Laboratories".
 * Only for sentences Margyn writes; tables and lookups keep Tally's exact name.
 */
function niceName(s) {
  // Tally names can carry a line break inside them, which arrives as "&#13;&#10;" or a real CR/LF.
  let t = String(s || '').replace(/&#(1[03]|x0?[ad]);/gi, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return t;
  t = t.replace(/[\s,.]+((pvt|private)\.?\s*)?(ltd|limited|llp)\.?(?=\s|$)/i, '').trim();
  if (t === t.toUpperCase() && /[A-Z]{3}/.test(t)) {
    t = t.toLowerCase().replace(/(^|[\s(/&-])([a-z])/g, (m, a, b) => a + b.toUpperCase())
      .replace(/\b(Llp|Pvt|Gst|Hdfc|Icici|Sbi|Idfc|Ipca|Usv|Mp|Up)\b/g, (w) => w.toUpperCase())
      .replace(/\b([a-z])(?=\.)/gi, (c) => c.toUpperCase())    // M.p. -> M.P.
      .replace(/\b((?:[A-Z]\.)+)([a-z])\b/g, (m, a, c) => a + c.toUpperCase());   // S.S.d -> S.S.D
  }
  return t;
}

/** "alkem" matches "ALKEM LABORATORIES LIMITED"; every word of the query must appear. */
function matcher(q) {
  const words = norm(q).split(' ').filter(Boolean);
  if (!words.length) return () => true;
  return (name) => { const n = ' ' + norm(name) + ' '; return words.every((w) => n.includes(w)); };
}

/* ---------------- periods ---------------- */

function todayIST(now) {
  const t = (now ? new Date(now) : new Date()).getTime() + 5.5 * 3600000;
  const d = new Date(t);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function fyStart(d) { const y = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; return new Date(Date.UTC(y, 3, 1)); }
const addDays = (d, n) => new Date(d.getTime() + n * DAY);
const monthStart = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const monthEnd = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));

const PERIODS = ['this_fy', 'last_fy', 'this_month', 'last_month', 'this_quarter', 'last_quarter', 'last_7_days', 'last_30_days', 'last_90_days', 'today', 'yesterday', 'this_week', 'last_week', 'all'];

/**
 * A period the model can name ("this_fy", "last_month", "2026-08", "2026-08-14")
 * or give as { from, to } in YYYY-MM-DD. Defaults to this financial year.
 */
function resolvePeriod(p, now) {
  const today = todayIST(now);
  let from, to, label;
  const spec = p && typeof p === 'object' ? p : String(p || 'this_fy').trim().toLowerCase();
  if (spec && typeof spec === 'object') {
    from = spec.from ? new Date(String(spec.from).slice(0, 10) + 'T00:00:00Z') : fyStart(today);
    to = spec.to ? new Date(String(spec.to).slice(0, 10) + 'T00:00:00Z') : today;
    if (Number.isNaN(from.getTime())) from = fyStart(today);
    if (Number.isNaN(to.getTime())) to = today;
    label = dayStr(from, true) + ' to ' + dayStr(to, true);
  } else if (/^\d{4}-\d{2}$/.test(spec)) {
    from = new Date(spec + '-01T00:00:00Z'); to = monthEnd(from); label = monthLabel(spec);
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(spec)) {
    from = new Date(spec + 'T00:00:00Z'); to = from; label = dayStr(from, true);
  } else {
    const fy = fyStart(today);
    const q0 = new Date(Date.UTC(fy.getUTCFullYear(), 3 + 3 * Math.floor(((today.getUTCMonth() + 9) % 12) / 3), 1));
    const dow = (today.getUTCDay() + 6) % 7;   // Monday = 0
    switch (spec) {
      case 'last_fy': from = new Date(Date.UTC(fy.getUTCFullYear() - 1, 3, 1)); to = addDays(fy, -1); label = 'last financial year (' + (fy.getUTCFullYear() - 1) + '-' + String(fy.getUTCFullYear()).slice(2) + ')'; break;
      case 'this_month': from = monthStart(today); to = today; label = 'this month so far (' + MON[today.getUTCMonth()] + ')'; break;
      case 'last_month': { const s = monthStart(addDays(monthStart(today), -1)); from = s; to = monthEnd(s); label = monthLabel(isoDay(s).slice(0, 7)); break; }
      case 'this_quarter': from = q0; to = today; label = 'this quarter so far'; break;
      case 'last_quarter': { const s = new Date(Date.UTC(q0.getUTCFullYear(), q0.getUTCMonth() - 3, 1)); from = s; to = addDays(q0, -1); label = 'last quarter (' + MON[s.getUTCMonth()] + '-' + MON[to.getUTCMonth()] + ')'; break; }
      case 'last_7_days': from = addDays(today, -6); to = today; label = 'the last 7 days'; break;
      case 'last_30_days': from = addDays(today, -29); to = today; label = 'the last 30 days'; break;
      case 'last_90_days': from = addDays(today, -89); to = today; label = 'the last 90 days'; break;
      case 'today': from = today; to = today; label = 'today'; break;
      case 'yesterday': from = addDays(today, -1); to = from; label = 'yesterday (' + dayStr(from) + ')'; break;
      case 'this_week': from = addDays(today, -dow); to = today; label = 'this week so far'; break;
      case 'last_week': from = addDays(today, -dow - 7); to = addDays(from, 6); label = 'last week'; break;
      case 'all': from = new Date(Date.UTC(2000, 0, 1)); to = today; label = 'everything synced'; break;
      default: from = fy; to = today; label = 'this financial year so far (' + fy.getUTCFullYear() + '-' + String(fy.getUTCFullYear() + 1).slice(2) + ')';
    }
  }
  if (to < from) { const t = from; from = to; to = t; }
  return { from, to, label, fromISO: isoDay(from), toISO: isoDay(to) };
}

/* ---------------- preparing the books ---------------- */

function kindOf(t) {
  if (A.isCreditNote(t)) return 'credit_note';
  if (A.isDebitNote(t)) return 'debit_note';
  if (A.isSalesType(t)) return 'sales';
  if (A.isPurchaseType(t)) return 'purchase';
  if (/receipt/i.test(t || '')) return 'receipt';
  if (/payment/i.test(t || '')) return 'payment';
  if (/contra/i.test(t || '')) return 'contra';
  if (/journal/i.test(t || '')) return 'journal';
  return 'other';
}
/* "VASAI SALES" / "KANDIVALI SALE": a renamed sales type is usually a branch or godown. */
function branchOf(typeName, kind) {
  if (!['sales', 'credit_note', 'purchase', 'debit_note'].includes(kind)) return null;
  const rest = String(typeName || '').replace(/\b(sales?|purchases?|invoices?|bills?|gst|tax|credit\s*notes?|debit\s*notes?|returns?|vouchers?)\b/gi, ' ').replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!rest) return null;
  return rest.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/**
 * Normalise the synced rows once. `book` is what tallyData.loadTallyBook returns;
 * `analytics` (optional) is computeAnalytics' output if the caller already has it.
 */
function prepare(book, opts) {
  const o = opts || {};
  const now = o.now ? new Date(o.now) : new Date();
  // The books as of today: entries dated later (EMIs entered in advance) wait for their date (tallyAnalytics.asOfToday).
  const asOf = A.asOfToday(book.ledgers || [], book.vouchers || [], now, book.balance_convention, Object.assign({ priorLedgers: book.priorLedgers || [] }, o.asOfDecision ? { decision: o.asOfDecision } : {}));
  book = Object.assign({}, book, { ledgers: asOf.ledgers, vouchers: asOf.vouchers });
  const ledgers = A.dedupe(book.ledgers || [], (l) => (l && l.name ? nameKey(l.name) : null),
    (a, b) => a.closing_balance != null && b.closing_balance == null);
  const all = A.dedupe(book.vouchers || [], (v) => (v && v.tally_guid ? 'g:' + v.tally_guid : null))
    .map((v) => (v && v.voucher_base ? Object.assign({}, v, { voucher_type_name: v.voucher_type, voucher_type: v.voucher_base }) : v));
  const analytics = o.analytics || A.computeAnalytics({
    ledgers: book.ledgers, vouchers: book.vouchers, bills: book.bills, overrides: book.overrides || {},
    syncRuns: book.syncRuns || [], diagnostics: book.diagnostics || null, edition: book.edition || null, now,
    balance_convention: book.balance_convention, priorLedgers: book.priorLedgers || [], itemMaster: book.item_master || [], source: book.source || 'tally',
    // The same "last 90 days" the Margin page uses: they end where the data ends.
    dataAsOf: (book.files && book.files.recovered && book.files.recovered.as_at) || book.lastSync || null
  });
  // The books handed to computeAnalytics are already as of today, so ledgers renamed in Tally are already moved
  // (tallyAnalytics.renamedInTally) and it would find none: keep the list asOfToday made, for the data check.
  if (asOf.renamed && asOf.renamed.length && analytics.quality && !(analytics.quality.renamed_in_tally || []).length) analytics.quality.renamed_in_tally = asOf.renamed;
  // The same for entries Tally's balances prove were deleted: they are already out, so say which.
  if (asOf.set_aside && asOf.set_aside.length && analytics.quality && !(analytics.quality.set_aside_deleted || []).length) analytics.quality.set_aside_deleted = asOf.set_aside;
  const classes = A.classifyLedgers(ledgers, book.overrides || {}, A.partyRolesFromVouchers(all));
  classes.set(nameKey(A.IMPLIED_SALES), { bucket: 'sales' });
  classes.set(nameKey(A.IMPLIED_PURCHASES), { bucket: 'purchases' });
  const placed = (name) => classes.get(name) || classes.get(nameKey(name)) || { bucket: 'unknown' };
  const cls = (name) => placed(name).bucket;
  // Each year's entries by that year's own Tally file (tallyAnalytics.priorClassifier).
  const priorCls = A.priorClassifier(book.priorLedgers, book.overrides || {}, A.partyRolesFromVouchers(all));
  const placedIn = (name, company) => (company && priorCls(name, company)) || placed(name);
  const clsIn = (name, company) => placedIn(name, company).bucket || cls(name);
  const bills = A.dedupe(calibrateBills(book.bills || [], all, { now }).bills,
    (b) => (b ? (b.direction || '') + '|' + nameKey(b.party_name) + '|' + nameKey(b.bill_ref) : null));

  const rows = [];
  for (const v of all) {
    if (!v || v.is_cancelled === true || A.isNonAccounting(v.voucher_type)) continue;
    const dt = A.parseDate(v.date);
    if (!dt) continue;
    const kind = kindOf(v.voucher_type);
    const typeName = v.voucher_type_name || v.voucher_type || '';
    const entries = Array.isArray(v.entries) ? v.entries : [];
    const partyEntry = entries.find((e) => e && e.is_party);
    const party = v.party_name || (partyEntry && partyEntry.ledger) || null;
    const imp = A.impliedEntry(v, entries);
    const r = {
      guid: v.tally_guid || null, dt, day: isoDay(dt), mk: isoDay(dt).slice(0, 7), kind, type: typeName,
      branch: branchOf(typeName, kind), party, partyBucket: party ? cls(party) : null, number: v.voucher_number || null,
      narration: v.narration ? String(v.narration).replace(/\s+/g, ' ').trim() : null,
      total: Math.abs(num(partyEntry ? partyEntry.amount : v.amount)) || Math.abs(num(v.amount)),
      sales: 0, returns: 0, purchases: 0, direct: 0, opex: 0, direct_income: 0, other_income: 0, tax_out: 0, tax_in: 0,
      lines: [], items: Array.isArray(v.items) ? v.items.filter((it) => it && it.item) : []
    };
    // Zoho Books: which invoices / bills a payment cleared, and any TDS withheld (dataLayer/books.js). Tally vouchers never carry it.
    if (Array.isArray(v.settles) && v.settles.length) r.settles = v.settles;
    for (const e of imp ? entries.concat([imp]) : entries) {
      if (!e || !e.ledger) continue;
      const a = num(e.amount);
      let bucket = clsIn(e.ledger, v.company_name);
      if (e.is_party && A.PL_BUCKETS.includes(bucket) && !A.placedForSure(placedIn(e.ledger, v.company_name).confidence)) bucket = 'balance_sheet';
      r.lines.push({ ledger: e.ledger, bucket, amount: a, party: !!e.is_party });
      switch (bucket) {
        case 'sales': if (a >= 0) r.sales += a; else r.returns += -a; break;
        case 'purchases': r.purchases += -a; break;
        case 'direct_expense': r.direct += -a; break;
        case 'opex': r.opex += -a; break;
        case 'direct_income': r.direct_income += a; break;
        case 'other_income': r.other_income += a; break;
        default: break;
      }
    }
    const gst = A.gstOf(r.lines, kind);
    r.tax_out = gst.out; r.tax_in = gst.in;
    rows.push(r);
  }
  rows.sort((a, b) => a.dt - b.dt);

  // Cost per unit for every item: average purchase price over everything synced, else what it cost to assemble.
  const assembled = A.assemblyCosts(all);
  const bought = {};
  for (const r of rows) {
    if (r.kind !== 'purchase' && r.kind !== 'debit_note') continue;
    const s = r.kind === 'debit_note' ? -1 : 1;
    for (const it of r.items) {
      const b = bought[it.item] || (bought[it.item] = { qty: 0, value: 0, vendors: {} });
      const val = it.abs_amount != null ? num(it.abs_amount) : Math.abs(num(it.amount));
      b.qty += s * num(it.qty); b.value += s * val;
      if (r.party) { const vv = b.vendors[r.party] || (b.vendors[r.party] = { qty: 0, value: 0 }); vv.qty += s * num(it.qty); vv.value += s * val; }
    }
  }
  // Zoho Books: the purchase rate on the item list, for an item no bill in the synced period carries.
  const listed = new Map((book.item_master || []).filter((m) => m && m.item && num(m.purchase_rate) > 0).map((m) => [m.item, num(m.purchase_rate)]));
  const unitCost = (item) => {
    const b = bought[item];
    if (b && b.qty > 0 && b.value > 0) return { cost: b.value / b.qty, basis: 'purchases' };
    const k = assembled[item];
    if (k && k.qty > 0 && k.value > 0) return { cost: k.value / k.qty, basis: 'assembly' };
    if (listed.has(item)) return { cost: listed.get(item), basis: 'item master' };
    return { cost: null, basis: 'unknown' };
  };

  const first = rows.length ? rows[0].dt : null, last = rows.length ? rows[rows.length - 1].dt : null;
  const closedMonths = (analytics.pnl || []).filter((m) => !m.provisional && !m.partial_start);
  const monthsNet = closedMonths.map((m) => m.net_sales).filter((x) => x > 0);
  const avgMonthlySales = monthsNet.length ? monthsNet.reduce((a, b) => a + b, 0) / monthsNet.length : 0;
  const ctx = {
    now, today: todayIST(now), book, analytics, ledgers, rows, bills, cls, assembled, bought, unitCost,
    coverage: { from: first, to: last },
    company: book.company || null, lastSync: book.lastSync || null,
    future: asOf.future,
    // Did Tally's balances already stop at today? (tallyAnalytics.asOfToday's tie-out guard; books health reads it)
    asOfGuard: asOf.guard,
    // Entries newer than Tally's balances: what each balance was brought up by, and what couldn't be settled (figureCheck.js holds it).
    balancesBehind: asOf.behind || null,
    avgMonthlySales,
    // What counts as "worth mentioning" scales with the business: 0.5% of a month's sales, at least ₹50,000.
    material: Math.max(50000, 0.005 * avgMonthlySales)
  };
  // Customers' bills lined up with their ledger balances (billTieOut.js): paid bills never knocked off in Tally
  // are set aside, and money owed that Tally never split into bills is added from the entries. The bills as
  // Tally lists them stay in billsAsInTally (the completeness check compares the two).
  ctx.billsAsInTally = bills;
  if (o.tieBills !== false) {
    // A bill that points the wrong way for a customer whose own balance says it's theirs is turned round first.
    try { const r = require('./billTieOut').rescueMisSigned(ctx); if (r.rescued) { ctx.bills = r.bills; ctx.billsAsInTally = r.bills; ctx.billsTurned = r.rescued; } }
    catch (e) { /* keep the bills as they were */ }
    try { const t = require('./billTieOut').tieReceivables(ctx); ctx.bills = t.bills; ctx.billTie = t.summary; }
    catch (e) { /* keep Tally's bills */ }
    if ((book.source || 'tally') === 'tally' && ((analytics.working_capital || {}).suppliers_tracked_billwise !== false)) {
      try { const t = require('./billTieOut').tieSuppliers(ctx); ctx.bills = t.bills; ctx.supplierTie = t.summary; }
      catch (e) { /* keep Tally's bills */ }
    }
    // Bills with no credit period are late once that customer's usual payment time has passed (usualPay.js).
    try { require('./usualPay').apply(ctx); } catch (e) { console.error('[books] usual payment time failed:', e.message); }
  }
  moneyByRow(ctx);
  // What is owed both ways, days to get paid and each customer's row, once, for every answer (billTieOut.tieWorkingCapital).
  if (o.tieBills !== false) { try { require('./billTieOut').tieWorkingCapital(ctx); } catch (e) { console.error('[books] owed totals failed:', e.message); } }
  return ctx;
}

/**
 * What each entry did to the money: r.moved (cash, bank and overdraft, + in), r.from_customers and r.to_suppliers.
 * Filed by the entry's own lines, the way the cash flow statement does it, not by the voucher's first party line:
 * a receipt from two customers, or a cash sale with no receipt voucher, counts in full, and moving money between
 * the business's own accounts (a sweep deposit, a transfer) counts as nothing (23 Dec 2026).
 */
function moneyByRow(ctx) {
  // cash: bank, cash in hand and a sweep deposit. od: overdraft and cash credit. Both are the business's own money accounts.
  const cashSet = new Set(), od = new Set();
  for (const l of ctx.ledgers || []) {
    if (!l || !l.name) continue;
    const b = ctx.cls(l.name), sweep = /sweep/i.test(l.name) && /deposit/i.test(l.parent || '');
    if (sweep) { cashSet.add(nameKey(l.name)); continue; }
    if (isBorrowing(ctx, l)) { if (b === 'bank_od' || b === 'bank' || /\b(o\.?\s?d|o\.?c\.?c|overdraft|cash\s*credit|c\.?c\.?\s*a\/?c)\b/i.test(l.name + ' ' + (l.parent || ''))) od.add(nameKey(l.name)); } else if (b === 'bank' || b === 'cash') cashSet.add(nameKey(l.name));
  }
  ctx.moneyAccounts = { cash: cashSet, od };
  const own = new Set([...cashSet, ...od]);
  for (const r of ctx.rows) {
    let moved = 0, cust = 0, sup = 0;
    const saleKind = r.kind === 'sales' || r.kind === 'credit_note', buyKind = r.kind === 'purchase' || r.kind === 'debit_note';
    for (const l of r.lines) {
      if (own.has(nameKey(l.ledger)) || (!l.party && (l.bucket === 'bank' || l.bucket === 'cash' || l.bucket === 'bank_od'))) { moved += -l.amount; continue; }
      if (l.bucket === 'debtor' || l.bucket === 'sales' || l.bucket === 'direct_income' || (l.bucket === 'tax' && saleKind)) cust += l.amount;
      else if (l.bucket === 'creditor' || l.bucket === 'purchases' || l.bucket === 'stock' || (l.bucket === 'tax' && buyKind)) sup += -l.amount;
    }
    const cash = Math.abs(moved) >= 0.5;
    r.moved = cash ? moved : 0; r.from_customers = cash ? cust : 0; r.to_suppliers = cash ? sup : 0;
    // One voucher for several parties: its amount is the money that moved, not the first party's share.
    if (cash && (r.kind === 'receipt' || r.kind === 'payment') && new Set(r.lines.filter((l) => l.bucket === 'debtor' || l.bucket === 'creditor' || l.party).map((l) => nameKey(l.ledger))).size > 1) r.total = Math.abs(moved);
  }
}
/** What customers pay in a usual month, counter sales included: the same closed months the Pulse Score averages sales over. */
function monthlyReceipts(ctx) {
  const pnl = ((ctx.analytics || {}).pnl || []).filter((r) => !r.provisional && !r.partial_start && num(r.net_sales) > 0).slice(-6);
  const whole = pnl.filter((r) => !r.costs_incomplete), months = new Set((whole.length ? whole : pnl).map((r) => r.month));
  if (!months.size) return null;
  let t = 0;
  for (const r of ctx.rows) if (months.has(r.day.slice(0, 7))) t += num(r.from_customers);
  return Math.max(0, Math.round(t / months.size));
}
/** Who an entry's money came from (receipts: customers) or went to (payments): [[name, amount]], every party on it. */
function moneyParts(r, measure, anyParty) {
  if (!r.moved) return [];
  const inn = measure === 'receipts', out = [];
  const whole = inn ? r.from_customers : r.to_suppliers + (r.moved < 0 ? Math.max(0, -(r.moved - r.from_customers + r.to_suppliers)) : 0);
  let named = 0;
  for (const l of r.lines) if (l.bucket === (inn ? 'debtor' : 'creditor')) { const a = inn ? l.amount : -l.amount; named += a; if (Math.abs(a) >= 0.5) out.push([l.ledger, a]); }
  const rest = whole - named;
  if (Math.abs(rest) >= 0.5) out.push([r.party || (inn ? '(cash sales)' : (r.lines.slice().sort((x, y) => x.amount - y.amount)[0] || {}).ledger) || '(no party)', rest]);
  // Asked about someone who isn't a customer (a partner putting money in): their receipt still answers.
  if (anyParty && inn && !out.length && r.kind === 'receipt' && r.moved > 0 && r.party) return [[r.party, r.moved]];
  return out;
}
/** Money one party paid (sign 1) or was paid (sign -1) in these rows: their own lines on entries that moved cash. */
function partyMoney(rows, key, sign) {
  const out = [];
  for (const r of rows) {
    if (!r.moved) continue;
    let a = 0;
    for (const l of r.lines) if (norm(l.ledger) === key) a += sign * l.amount;
    if (Math.abs(a) < 0.5 && norm(r.party) === key && Math.sign(r.moved) === sign && !r.lines.some((l) => norm(l.ledger) === key)) a = Math.abs(r.moved);
    if (a > 0.5) out.push({ r, dt: r.dt, amount: a });
  }
  return out;
}

function inPeriod(r, per) { return r.dt >= per.from && r.dt <= per.to; }

/** What the books can't tell about this period, said once. */
function periodNotes(ctx, per) {
  const notes = [];
  const c = ctx.coverage;
  if (!c.from) { notes.push(`No ${SRC(ctx)} entries have synced yet.`); return notes; }
  if (per.from < c.from) notes.push(`Margyn has your ${SRC(ctx)} entries only from ${dayStr(c.from, true)} (this financial year). Anything earlier isn't synced yet, so it can't be counted.`);
  const unfinished = (ctx.analytics.pnl || []).filter((m) => m.costs_incomplete && m.month >= per.fromISO.slice(0, 7) && m.month <= per.toISO.slice(0, 7));
  for (const m of unfinished) notes.push(`${monthLabel(m.month)} looks unfinished in ${SRC(ctx)}: running costs are ${inr(m.opex)} against a usual ${inr(m.typical_opex)}, so its profit is overstated until salaries and other costs are booked.`);
  const cur = isoDay(ctx.today).slice(0, 7);
  if (per.toISO.slice(0, 7) >= cur && per.fromISO.slice(0, 7) <= cur) notes.push(`${MON[ctx.today.getUTCMonth()]} is still in progress.`);
  return notes;
}

function sourceLine(ctx) {
  const when = ctx.lastSync ? new Date(new Date(ctx.lastSync).getTime() + 5.5 * 3600000) : null;
  const hrs = ctx.lastSync ? Math.round((ctx.now - new Date(ctx.lastSync)) / 3600000) : null;
  return `From your ${BOOKS(ctx)}${ctx.company ? ' (' + ctx.company + ')' : ''}${when ? ', last synced ' + dayStr(when) + ' ' + String(when.getUTCHours()).padStart(2, '0') + ':' + String(when.getUTCMinutes()).padStart(2, '0') + ' IST' : ''}${hrs != null && hrs > 26 ? ' (' + hrs + ' hours ago: the Tally PC may be off, so the latest entries may be missing)' : ''}.`;
}

/* ---------------- 1. totals for a period ---------------- */

function sumRows(rows) {
  const t = { sales: 0, returns: 0, sales_incl_gst: 0, purchases: 0, direct: 0, opex: 0, direct_income: 0, other_income: 0, receipts: 0, other_receipts: 0, payments: 0, vendor_payments: 0, tax_out: 0, tax_in: 0, invoices: 0, customers: new Set() };
  for (const r of rows) {
    t.sales += r.sales; t.returns += r.returns; t.purchases += r.purchases; t.direct += r.direct; t.opex += r.opex;
    t.direct_income += r.direct_income; t.other_income += r.other_income; t.tax_out += r.tax_out; t.tax_in += r.tax_in;
    if (r.kind === 'sales') { t.sales_incl_gst += r.total; t.invoices++; if (r.party) t.customers.add(norm(r.party)); }
    if (r.kind === 'credit_note') t.sales_incl_gst -= r.total;
    // Money that moved, from the entry's own lines (moneyByRow): received less paid is the change in cash.
    if (r.moved) {
      const rest = r.moved - r.from_customers + r.to_suppliers;
      t.receipts += r.from_customers; t.vendor_payments += r.to_suppliers;
      t.payments += r.to_suppliers; if (rest > 0) t.other_receipts += rest; else if (r.moved < 0) t.payments += -rest;   // a receipt short by TDS isn't money paid out
    }
  }
  t.net_sales = t.sales - t.returns;
  t.gross = t.net_sales + t.direct_income - t.purchases - t.direct;
  t.net = t.gross + t.other_income - t.opex;
  return t;
}

function summary(ctx, args) {
  const a = args || {};
  const per = resolvePeriod(a.period || (a.from || a.to ? { from: a.from, to: a.to } : 'this_fy'), ctx.now);
  const rows = ctx.rows.filter((r) => inPeriod(r, per));
  const t = sumRows(rows);
  const out = {
    source: sourceLine(ctx),
    period: per.label, from: per.fromISO, to: per.toISO,
    sales_before_gst: inr(t.net_sales),
    sales_including_gst: inr(t.sales_incl_gst),
    returns_and_credit_notes: inr(t.returns),
    purchases: inr(t.purchases),
    direct_costs: inr(t.direct),
    gross_profit: inr(t.gross) + ' (' + pctStr(pctOf(t.gross, t.net_sales)) + ' of sales, before stock change)',
    running_costs: inr(t.opex),
    profit: inr(t.net) + ' (' + pctStr(pctOf(t.net, t.net_sales)) + ' of sales, before stock change)',
    money_received_from_customers: inr(t.receipts),
    other_money_in: inr(t.other_receipts) + ' (loans, transfers from others, capital and other money not from a customer; moves between your own accounts aren\'t counted)',
    money_paid_out: inr(t.payments) + ' (of which ' + inr(t.vendor_payments) + ' to suppliers)',
    sales_invoices: t.invoices,
    customers_billed: t.customers.size,
    average_invoice: t.invoices ? inr(t.sales / t.invoices) : null,
    gst_on_sales_less_gst_on_purchases: inr(t.tax_out - t.tax_in)
  };
  if (noGstOnSales(ctx) && t.net_sales > 0 && Math.abs(t.tax_out) < 1) {
    delete out.gst_on_sales_less_gst_on_purchases;
    out.gst = `No GST is charged on sales in ${SRC(ctx)}.` + (t.tax_in >= 1 ? ` GST paid on purchases, kept apart in the books: ${inr(t.tax_in)}. This is not a refund due.` : '');
  }
  // The whole synced year: Tally's stock change is known, so give the profit after it too.
  const P = ctx.analytics.period || {};
  if (P.from && per.fromISO <= P.from && per.toISO >= P.to && P.net_profit_after_stock != null) {
    out.profit_after_stock_change = inr(P.net_profit_after_stock) + ' (' + pctStr(P.net_margin_pct_after_stock) + '), gross margin ' + pctStr(P.gross_margin_pct_after_stock) + '. Indicative: uses the stock value ' + SRC(ctx) + ' holds.';
  }
  const months = [...new Set(rows.map((r) => r.mk))].sort();
  if (months.length > 1) {
    out.by_month = months.map((mk) => {
      const m = sumRows(rows.filter((r) => r.mk === mk));
      const pm = (ctx.analytics.pnl || []).find((x) => x.month === mk) || {};
      return { month: monthLabel(mk), sales: inr(m.net_sales), gross_margin_before_stock_change: pctStr(pctOf(m.gross, m.net_sales)), profit: inr(m.net), note: pm.costs_incomplete ? 'costs not fully booked' : pm.provisional ? 'in progress' : undefined };
    });
  }
  // Same length of time just before, when the books cover it.
  const len = Math.round((per.to - per.from) / DAY) + 1;
  // Whole calendar months (October, a quarter) compare with the same number of whole months before, as the Margin
  // page does; anything else with the same number of days. (1 Nov 2026: "October" against 31 Aug–30 Sep read
  // +32.2% here and +33.7% on Margin.)
  const wholeMonths = per.from.getUTCDate() === 1 && per.to.getTime() === monthEnd(per.to).getTime()
    ? (per.to.getUTCFullYear() - per.from.getUTCFullYear()) * 12 + per.to.getUTCMonth() - per.from.getUTCMonth() + 1 : 0;
  const prevTo = addDays(per.from, -1);
  const prevFrom = wholeMonths ? new Date(Date.UTC(per.from.getUTCFullYear(), per.from.getUTCMonth() - wholeMonths, 1)) : addDays(per.from, -len);
  if (ctx.coverage.from && prevFrom >= ctx.coverage.from && len <= 120) {
    const p = sumRows(ctx.rows.filter((r) => r.dt >= prevFrom && r.dt <= prevTo));
    if (p.net_sales > 0) out.compared_with_the_period_before = { period: dayStr(prevFrom) + ' to ' + dayStr(prevTo), sales: inr(p.net_sales), change: (t.net_sales >= p.net_sales ? '+' : '') + pctStr(pctOf(t.net_sales - p.net_sales, p.net_sales)) };
  }
  const notes = periodNotes(ctx, per);
  notes.push('Sales before GST are what the business earned; including GST is what customers were billed.');
  out.notes = notes;
  return out;
}

/* ---------------- 2. break a figure down ---------------- */

const MEASURES = ['sales', 'sales_including_gst', 'returns', 'purchases', 'expenses', 'running_costs', 'direct_costs', 'receipts', 'payments', 'gst', 'ledger', 'quantity_sold', 'quantity_bought', 'margin'];
const GROUPS = ['month', 'day', 'customer', 'vendor', 'party', 'ledger', 'item', 'branch', 'voucher_type'];

function breakdown(ctx, args) {
  const a = args || {};
  let measure = MEASURES.includes(a.measure) ? a.measure : 'sales';
  let by = GROUPS.includes(a.by) ? a.by : 'month';
  if (by === 'vendor' || by === 'customer') by = 'party';
  const per = resolvePeriod(a.period || (a.from || a.to ? { from: a.from, to: a.to } : 'this_fy'), ctx.now);
  const top = Math.max(1, Math.min(50, parseInt(a.top, 10) || 10));
  const fParty = a.party ? matcher(a.party) : null;
  const fLedger = a.ledger ? matcher(a.ledger) : null;
  const fItem = a.item ? matcher(a.item) : null;
  const fBranch = a.branch ? matcher(a.branch) : null;
  if (measure === 'ledger' && !fLedger) return { error: 'Say which ledger: measure "ledger" needs ledger, e.g. "commission", "freight", "salary".' };
  const itemLevel = by === 'item' || measure === 'quantity_sold' || measure === 'quantity_bought' || measure === 'margin' || !!fItem;
  // Purchases by item (Zoho's "Purchases by Item"): bills and purchase vouchers, less debit notes / vendor credits.
  const buySide = measure === 'purchases' || measure === 'quantity_bought';

  const groups = new Map();
  const add = (key, amount, count) => {
    const k = key == null || key === '' ? '(none)' : key;
    const g = groups.get(k) || { name: k, value: 0, count: 0 };
    g.value += amount; g.count += count || 0; groups.set(k, g);
  };
  const keyOf = (r, extra) => {
    switch (by) {
      case 'month': return r.mk;
      case 'day': return r.day;
      case 'party': return r.party || '(no party)';
      case 'branch': return r.branch || 'Main';
      case 'voucher_type': return r.type;
      case 'item': return extra;
      case 'ledger': return extra;
      default: return r.mk;
    }
  };
  let costMissing = 0;
  for (const r of ctx.rows) {
    if (!inPeriod(r, per)) continue;
    if (fParty && measure !== 'receipts' && measure !== 'payments' && !fParty(r.party)) continue;
    if (fBranch && !fBranch(r.branch || 'Main')) continue;
    if (itemLevel) {
      const sign = buySide ? (r.kind === 'debit_note' ? -1 : r.kind === 'purchase' ? 1 : 0) : (r.kind === 'credit_note' ? -1 : r.kind === 'sales' ? 1 : 0);
      if (!sign) continue;
      for (const it of r.items) {
        if (fItem && !fItem(it.item)) continue;
        const val = it.abs_amount != null ? num(it.abs_amount) : Math.abs(num(it.amount));
        const qty = num(it.qty);
        let v;
        if (measure === 'quantity_sold' || measure === 'quantity_bought') v = sign * qty;
        else if (measure === 'margin') {
          const c = ctx.unitCost(it.item);
          if (c.cost == null) { costMissing += sign * val; continue; }
          v = sign * (val - qty * c.cost);
        } else v = sign * val;
        add(keyOf(r, it.item), v, 1);
      }
      continue;
    }
    if ((measure === 'receipts' || measure === 'payments') && by !== 'ledger') {
      for (const [name, amt] of moneyParts(r, measure, !!fParty)) { if (fParty && !fParty(name)) continue; add(by === 'party' ? name : keyOf(r), amt, 1); }
      continue;
    }
    const lineMeasure = by === 'ledger' || measure === 'ledger';
    if (lineMeasure) {
      for (const l of r.lines) {
        if (l.party && !A.PL_BUCKETS.includes(l.bucket)) continue;
        let v = null;
        if (measure === 'ledger') { if (fLedger(l.ledger) && (l.bucket !== 'tax' || /\b(tds|tcs|gst|tax)\b/i.test(a.ledger))) v = -l.amount; }
        else if (fLedger && !fLedger(l.ledger)) continue;
        else if (measure === 'expenses' && (l.bucket === 'opex' || l.bucket === 'direct_expense')) v = -l.amount;
        else if (measure === 'running_costs' && l.bucket === 'opex') v = -l.amount;
        else if (measure === 'direct_costs' && l.bucket === 'direct_expense') v = -l.amount;
        else if (measure === 'purchases' && l.bucket === 'purchases') v = -l.amount;
        else if ((measure === 'sales' || measure === 'returns') && l.bucket === 'sales') v = measure === 'sales' ? l.amount : (l.amount < 0 ? -l.amount : 0);
        else if (measure === 'gst' && (r.tax_out || r.tax_in) && l.bucket === 'tax' && !A.NOT_GST.test(l.ledger)) v = l.amount;
        if (v == null) continue;
        add(keyOf(r, l.ledger), v, 1);
      }
      continue;
    }
    let v = 0;
    switch (measure) {
      case 'sales': v = r.sales - r.returns; if (r.kind !== 'sales' && r.kind !== 'credit_note' && !v) continue; break;
      case 'sales_including_gst': if (r.kind === 'sales') v = r.total; else if (r.kind === 'credit_note') v = -r.total; else continue; break;
      case 'returns': v = r.returns; if (!v) continue; break;
      case 'purchases': v = r.purchases; if (!v) continue; break;
      case 'expenses': v = r.opex + r.direct; if (!v) continue; break;
      case 'running_costs': v = r.opex; if (!v) continue; break;
      case 'direct_costs': v = r.direct; if (!v) continue; break;
      case 'gst': v = r.tax_out - r.tax_in; if (!v) continue; break;
      default: continue;
    }
    // Sales: "entries" is the number of invoices. A credit note lowers the amount but isn't another sale
    // (1 Nov 2026: October read "138 invoices", Zoho has 129 and 9 credit notes).
    add(keyOf(r), v, (measure === 'sales' || measure === 'sales_including_gst') && r.kind === 'credit_note' ? 0 : 1);
  }

  let list = [...groups.values()];
  const total = list.reduce((s, g) => s + g.value, 0);
  if (by === 'month' || by === 'day') list.sort((x, y) => (x.name < y.name ? -1 : 1));
  else list.sort((x, y) => (a.order === 'asc' ? x.value - y.value : y.value - x.value));
  const shown = (by === 'month' || by === 'day') ? list.slice(-Math.max(top, by === 'month' ? 12 : top)) : list.slice(0, top);
  const rest = list.filter((g) => !shown.includes(g));
  const unit = measure === 'quantity_sold' || measure === 'quantity_bought' ? (v) => Math.round(v).toLocaleString('en-IN') + ' units' : inr;
  const out = {
    source: sourceLine(ctx),
    measure, by: a.by || by, period: per.label,
    filters: [a.party && 'party ~ "' + a.party + '"', a.ledger && 'ledger ~ "' + a.ledger + '"', a.item && 'item ~ "' + a.item + '"', a.branch && 'branch ~ "' + a.branch + '"'].filter(Boolean).join(', ') || 'none',
    total: unit(total),
    rows: shown.map((g) => ({
      name: by === 'month' ? monthLabel(g.name) : by === 'day' ? dayStr(new Date(g.name + 'T00:00:00Z')) : g.name,
      amount: unit(g.value),
      share: measure === 'quantity_sold' || measure === 'quantity_bought' || !total ? undefined : pctStr(pctOf(g.value, total)),
      entries: g.count,
      rupees: measure === 'quantity_sold' || measure === 'quantity_bought' ? undefined : Math.round(g.value)
    })),
    groups_found: list.length
  };
  if (rest.length) out.everything_else = { groups: rest.length, amount: unit(rest.reduce((s, g) => s + g.value, 0)) };
  if (!list.length) out.note = 'Nothing matched in ' + per.label + '. Check the spelling of the name, or try a longer period.';
  if (measure === 'ledger') {
    const names = [...new Set(ctx.rows.flatMap((r) => r.lines.filter((l) => fLedger(l.ledger) && (l.bucket !== 'tax' || /\b(tds|tcs|gst|tax)\b/i.test(a.ledger))).map((l) => l.ledger)))].slice(0, 8);
    out.ledgers_matched = names;
    out.sign_note = 'Positive = money spent / debited to the ledger; negative = credited (income).';
  }
  if (measure === 'margin') out.margin_note = 'Margin = sales value less quantity x average cost (purchase price, or for kits you assemble, the cost of the parts).' + (costMissing ? ' ' + inr(costMissing) + ' of sales had no known cost and is left out.' : '');
  if (itemLevel && !ctx.rows.some((r) => r.items.length)) out.note = `Item lines haven't synced from ${SRC(ctx)} for these vouchers, so item-level figures aren't available.`;
  out.notes = periodNotes(ctx, per);
  if (measure === 'sales' || measure === 'sales_including_gst') out.entries_note = '"entries" = sales invoices. Credit notes are taken off the amount but not counted as entries.';
  out.rupees_note = '"rupees" is for charts only; say the "amount" text.';
  return out;
}

/* ---------------- 3. find entries ---------------- */

function findEntries(ctx, args) {
  const a = args || {};
  const per = resolvePeriod(a.period || (a.from || a.to ? { from: a.from, to: a.to } : 'all'), ctx.now);
  const fParty = a.party ? matcher(a.party) : null, fLedger = a.ledger ? matcher(a.ledger) : null, fItem = a.item ? matcher(a.item) : null;
  const fText = a.text ? matcher(a.text) : null;
  const kinds = { sales: ['sales'], sale: ['sales'], invoice: ['sales'], purchase: ['purchase'], purchases: ['purchase'], bill: ['purchase'], receipt: ['receipt'], receipts: ['receipt'], payment: ['payment'], payments: ['payment'], credit_note: ['credit_note'], return: ['credit_note'], debit_note: ['debit_note'], journal: ['journal'], contra: ['contra'] };
  const kset = a.kind ? kinds[String(a.kind).toLowerCase()] : null;
  const min = a.min_amount != null ? num(a.min_amount) : null, max = a.max_amount != null ? num(a.max_amount) : null;
  const numQ = a.number ? norm(a.number) : null;
  let hits = ctx.rows.filter((r) => inPeriod(r, per)
    && (!kset || kset.includes(r.kind))
    && (!fParty || fParty(r.party) || r.lines.some((l) => (l.party || l.bucket === 'debtor' || l.bucket === 'creditor') && fParty(l.ledger)))
    && (!fLedger || r.lines.some((l) => fLedger(l.ledger)))
    && (!fItem || r.items.some((it) => fItem(it.item)))
    && (!fText || fText((r.narration || '') + ' ' + (r.party || '') + ' ' + (r.number || '')))
    && (!numQ || norm(r.number) === numQ || norm(r.number).endsWith(numQ))
    && (min == null || r.total >= min) && (max == null || r.total <= max));
  const count = hits.length, total = hits.reduce((s, r) => s + r.total, 0);
  hits = a.sort === 'largest' ? hits.sort((x, y) => y.total - x.total) : hits.sort((x, y) => y.dt - x.dt);
  const limit = Math.max(1, Math.min(30, parseInt(a.limit, 10) || 12));
  const out = {
    source: sourceLine(ctx), period: per.label,
    found: count, total_of_found: inr(total),
    entries: hits.slice(0, limit).map((r) => ({
      date: dayStr(r.dt, true), type: r.type, number: r.number, party: r.party, amount: inr(r.total),
      narration: r.narration ? r.narration.slice(0, 90) : undefined,
      items: r.items.length ? r.items.slice(0, 3).map((it) => it.item + (it.qty ? ' x' + num(it.qty) : '')).join('; ') + (r.items.length > 3 ? ' +' + (r.items.length - 3) + ' more' : '') : undefined
    })),
    showing: count > limit ? `${a.sort === 'largest' ? 'largest' : 'latest'} ${limit} of ${count}` : 'all'
  };
  // Zoho Books / Odoo keep each document's own balance, so say what is still owed on each invoice and bill.
  // Without it the model saw an invoice and a payment and guessed "still unpaid" (31 Oct, INV-00762 paid with TDS).
  // Tally answers are left exactly as they were.
  if (!isTallyBook(ctx)) {
    const open = new Map(ctx.bills.map((b) => [(b.direction === 'payable' ? 'p:' : 'r:') + norm(b.bill_ref), Math.abs(num(b.closing_balance))]));
    const paidBy = paymentsByDocument(ctx);
    for (const [e, r] of out.entries.map((e, i) => [e, hits[i]])) {
      if (r.settles) e.cleared = clearedLine(r);
      if (r.kind !== 'sales' && r.kind !== 'purchase') continue;
      const left = open.get((r.kind === 'purchase' ? 'p:' : 'r:') + norm(r.number));
      e.still_owed = left != null && left >= 1 ? inr(left) : 'nothing: paid or settled in full';
      const by = paidBy.get((r.kind === 'purchase' ? 'p:' : 'r:') + norm(r.number));
      if (by) e.paid_by = by.slice(-4).map((x) => x.line);
    }
  }
  return out;
}

/* Which invoices a Zoho payment cleared, in words: "cleared INV-00762 (₹1,796 TDS withheld)". */
function clearedLine(r) {
  const parts = (r.settles || []).map((x) => x.ref + (r.settles.length > 1 && x.amount != null ? ' ' + inr(x.amount) : '') + (x.tax_withheld >= 1 ? ' (' + inr(x.tax_withheld) + ' TDS withheld)' : ''));
  return parts.length ? 'cleared ' + parts.join(', ') : undefined;
}
/** 'r:'|'p:' + document number -> [{ line: "₹87,985 on 31 Oct cleared INV-00762 (₹1,796 TDS withheld)" }], oldest first. */
function paymentsByDocument(ctx) {
  if (ctx._paidBy) return ctx._paidBy;
  const m = new Map();
  for (const r of ctx.rows) {
    if (!r.settles || (r.kind !== 'receipt' && r.kind !== 'payment')) continue;
    for (const x of r.settles) {
      const k = (r.kind === 'payment' ? 'p:' : 'r:') + norm(x.ref);
      const amt = x.amount != null ? x.amount : r.total;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push({ line: inr(amt) + ' on ' + dayStr(r.dt, true) + (r.number ? ' (payment ' + r.number + ')' : '') + ' cleared ' + x.ref + (x.tax_withheld >= 1 ? ' (' + inr(x.tax_withheld) + ' TDS withheld)' : '') });
    }
  }
  ctx._paidBy = m;
  return m;
}
/** Tally keeps bills apart from vouchers; Zoho Books and Odoo carry each document's balance. */
const isTallyBook = (ctx) => /^tally/i.test(SRC(ctx));

/* ---------------- bills: who owes what ---------------- */

const AGE_BUCKETS = [['not yet due', -Infinity, 0], ['1-30 days late', 1, 30], ['31-60 days late', 31, 60], ['61-90 days late', 61, 90], ['91-180 days late', 91, 180], ['181-365 days late', 181, 365], ['over a year late', 366, Infinity]];
/** Suppliers not kept bill by bill in Tally: what each is owed, rebuilt from the entries (cashFlowModel). */
function supplierLedgerBills(ctx) {
  if (ctx._supOpen === undefined) {
    const wc = (ctx.analytics && ctx.analytics.working_capital) || {};
    ctx._supOpen = wc.suppliers_tracked_billwise === false ? require('./cashFlowModel').supplierOpenItems(ctx) : null;
  }
  return ctx._supOpen;
}
function billRows(ctx, direction) {
  const led = direction === 'payable' ? supplierLedgerBills(ctx) : null;
  if (led) {
    const t = ctx.today.getTime();
    return led.items.map((b) => {
      const due = A.parseDate(b.due_day);
      return { party: b.party, ref: b.ref, date: b.bill_day ? A.parseDate(b.bill_day) : null, due, amount: b.amount, late: due ? Math.max(0, Math.round((t - due.getTime()) / 86400000)) : 0, kind: b.kind || 'trade' };
    }).filter((b) => b.amount >= 1);
  }
  // Payables say which creditors are trade suppliers and which are commission, salaries or family (cashFlowModel.creditorKinds).
  const CF = direction === 'payable' ? require('./cashFlowModel') : null;
  return ctx.bills.filter((b) => !b.advance && (direction === 'payable' ? b.direction === 'payable' : b.direction !== 'payable'))
    .map((b) => {
      const o = { party: b.party_name || 'Unknown', ref: b.bill_ref || null, date: A.parseDate(b.bill_date), due: A.parseDate(b.due_date), amount: Math.abs(num(b.closing_balance)), late: b.overdue_days == null ? 0 : num(b.overdue_days) };
      if (CF) o.kind = CF.creditorKindOf(ctx, o.party);
      if (b.usual_days != null) o.usual = b.usual_days;
      return o;
    })
    .filter((b) => b.amount >= 1);
}
/** Payables owed to trade suppliers only: commission, salaries and family balances are paid on their own timetable. */
const tradeOnly = (bills) => bills.filter((b) => !b.kind || b.kind === 'trade');
function ageing(bills) {
  return Object.fromEntries(AGE_BUCKETS.map(([label, lo, hi]) => [label, inr(bills.filter((b) => b.late >= lo && b.late <= hi).reduce((s, b) => s + b.amount, 0))]));
}
/** How long a bill has been owed: days past its due date, or its age where no credit period was agreed (usualPay.js). */
const owedFor = (b) => num(b.late) + num(b.usual);
function byParty(bills) {
  const m = new Map();
  for (const b of bills) {
    const k = norm(b.party);
    const g = m.get(k) || { party: b.party, total: 0, overdue: 0, oldest: 0, age: 0, bills: 0 };
    g.age = Math.max(g.age, owedFor(b)); g.total += b.amount; g.bills++;
    if (b.late > 0) g.overdue += b.amount;
    if (b.late > g.oldest) g.oldest = b.late;
    m.set(k, g);
  }
  return [...m.values()].sort((x, y) => y.total - x.total);
}
function dailySales90(ctx) {
  const from = addDays(ctx.today, -89);
  const t = sumRows(ctx.rows.filter((r) => r.dt >= from));
  return t.net_sales > 0 ? t.net_sales / 90 : ctx.avgMonthlySales / 30;
}

/** What customers are billed a day, GST included: what they owe and pay includes it (the base "days to get paid" uses). */
function dailyBilled90(ctx) {
  const b = num(((ctx.analytics || {}).working_capital || {}).billed_90d);
  return b > 0 ? b / 90 : dailySales90(ctx);
}

/** Open customer bills Tally holds no credit period for. usual: how many of them are judged by when customers usually pay (usualPay.js). null when there are none. */
function noCreditPeriod(ctx, match) {
  const day = (d) => { const t = A.parseDate(d); return t ? t.getTime() : null; };
  const all = (ctx.bills || []).filter((b) => b.direction === 'receivable' && !b.advance && Math.abs(num(b.closing_balance)) >= 1 && (!match || match(b.party_name)));
  const none = all.filter((b) => b.usual_days != null || !b.due_date || (day(b.bill_date) !== null && day(b.bill_date) === day(b.due_date)));
  return none.length ? { count: none.length, of: all.length, amount: none.reduce((t, b) => t + Math.abs(num(b.closing_balance)), 0),
    usual: none.filter((b) => b.usual_days != null).length, typical_days: ctx.usualPay && ctx.usualPay.typical != null ? Math.round(ctx.usualPay.typical) : null } : null;
}

function moneyOwed(ctx, args) {
  const a = args || {};
  const dir = /pay|owe them|vendor|supplier/i.test(a.direction || '') ? 'payable' : 'receivable';
  let bills = billRows(ctx, dir);
  if (a.party) { const f = matcher(a.party); bills = bills.filter((b) => f(b.party)); }
  // Commission, salaries and family balances are owed but not "overdue to suppliers": counted in the total, apart.
  const nonTrade = dir === 'payable' ? bills.filter((b) => b.kind && b.kind !== 'trade') : [];
  const total = bills.reduce((s, b) => s + b.amount, 0), overdue = tradeOnly(bills).filter((b) => b.late > 0).reduce((s, b) => s + b.amount, 0);
  const parties = byParty(bills.map((b) => (b.kind && b.kind !== 'trade' ? Object.assign({}, b, { late: 0 }) : b)));
  const top = Math.max(1, Math.min(25, parseInt(a.top, 10) || 10));
  const wc = ctx.analytics.working_capital || {};
  const out = {
    source: sourceLine(ctx) + (dir === 'payable' && wc.suppliers_tracked_billwise === false && isTallyBook(ctx) ? ' From each supplier\'s ledger balance as of the last sync.' : ' Bill-wise outstanding as of the last sync.'),
    direction: dir === 'payable' ? 'what you owe vendors' : 'what customers owe you',
    total: inr(total), overdue: inr(overdue) + (total ? ' (' + pctStr(pctOf(overdue, total)) + ')' : ''),
    parties: parties.length,
    // How many of them are late (1 Nov 2026: Margyn hedged "I can't confirm every one of the 41 is late").
    parties_overdue: parties.filter((g) => g.overdue > 0).length,
    ageing: ageing(tradeOnly(bills)),
    largest: parties.slice(0, top).map((g) => ({ [dir === 'payable' ? 'vendor' : 'customer']: g.party, owed: inr(g.total), overdue: inr(g.overdue), oldest_bill_days_late: g.oldest, bills: g.bills })),
    most_overdue: parties.filter((g) => g.overdue > 0).sort((x, y) => y.overdue - x.overdue).slice(0, 5).map((g) => ({ name: g.party, overdue: inr(g.overdue), oldest_days_late: g.oldest }))
  };
  if (dir === 'receivable' && isTallyBook(ctx)) {
    const n = noCreditPeriod(ctx, a.party ? matcher(a.party) : null);
    const U = require('./usualPay');
    if (n && n.usual) {
      out.how_late_is_counted = `${n.count} of ${n.of} open bills (${inr(n.amount)}) have no credit period in Tally, so each is late once it is older than that customer usually takes to pay, from their payments in the last six months (never more than ${U.CAP} days). A customer with too few payments to judge gets the usual time over all customers${n.typical_days != null ? ', ' + n.typical_days + ' days' : ''}. A credit period set in Tally is used instead where there is one.`;
      const f = a.party ? matcher(a.party) : null, owes = new Map(parties.map((g) => [norm(g.party), g.total]));
      const slow = U.slowing(ctx).filter((p) => owes.get(norm(p.name)) > 0 && (!f || f(p.name))).slice(0, 5);
      if (slow.length) out.taking_longer_to_pay = slow.map((p) => ({ customer: p.name, used_to_take: p.was + ' days', last_60_days: p.now + ' days', owes: inr(owes.get(norm(p.name))) }));
    } else if (n) out.how_late_is_counted = `${n.count} of ${n.of} open bills (${inr(n.amount)}) have no credit period in Tally, so they count as late from the bill date. With a credit period set on the customer in Tally, only bills past it would be late.`;
  }
  if (nonTrade.length) {
    const L = require('./cashFlowModel').NON_TRADE_LABEL, by = new Map();
    for (const b of nonTrade) by.set(b.kind, (by.get(b.kind) || 0) + b.amount);
    out.owed_besides_suppliers = { total: inr(nonTrade.reduce((s, b) => s + b.amount, 0)), by_kind: [...by.entries()].map(([k, v]) => ({ what: L[k] || k, amount: inr(v) })),
      note: 'Commission agents, staff and the owner\'s family are kept under creditors in the books. They are in the total but not in "overdue", which counts trade suppliers only.' };
  }
  if (!isTallyBook(ctx)) {
    // "Which bills are due this week?": the bills themselves, not only the total (Zoho Books / Odoo; Tally unchanged).
    const t = ctx.today.getTime(), week = bills.filter((b) => b.due && b.due.getTime() >= t - 86400000 && b.due.getTime() <= t + 7 * 86400000)
      .sort((x, y) => x.due - y.due);
    out.due_next_7_days = { total: inr(week.reduce((s, b) => s + b.amount, 0)), count: week.length,
      list: week.slice(0, 15).map((b) => ({ [dir === 'payable' ? 'vendor' : 'customer']: b.party, number: b.ref, due: dayStr(b.due, true), amount: inr(b.amount) })) };
  }
  const veryOld = parties.filter((g) => g.age > 365);
  if (veryOld.length) out.over_a_year_old = { amount: inr(bills.filter((b) => owedFor(b) > 365).reduce((s, b) => s + b.amount, 0)), names: veryOld.slice(0, 6).map((g) => g.party + ' (' + g.age + ' days)'), note: `Bills this old are usually disputed, short-paid or already settled but not knocked off in ${SRC(ctx)}. Worth a review: chase, settle, or write off.` };
  // Zoho Books / Odoo call what customers owe invoices, not bills (31 Oct: "across 30 bills"). Tally unchanged.
  if (dir === 'receivable' && !isTallyBook(ctx)) {
    out.source = sourceLine(ctx) + ' Invoice by invoice, as of the last sync.';
    out.largest = out.largest.map(({ oldest_bill_days_late, bills: n, ...g }) => Object.assign(g, { oldest_invoice_days_late: oldest_bill_days_late, invoices: n }));
    if (out.over_a_year_old) out.over_a_year_old.note = out.over_a_year_old.note.replace(/^Bills this old/, 'Invoices this old');
  }
  if (dir === 'receivable') {
    if (wc.dso_days != null) out.days_to_get_paid = Math.round(wc.dso_days) + ' days on average (last 90 days of sales)';
    const d = dailyBilled90(ctx);
    if (d > 0) out.what_faster_collection_frees = 'Every 10 days faster that customers pay frees about ' + inr(d * 10) + ' of cash (based on ' + inr(d) + ' billed a day, GST included, over the last 90 days).';
  } else if (wc.dpo_days != null) out.days_you_take_to_pay = Math.round(wc.dpo_days) + ' days on average';
  else if (wc.suppliers_tracked_billwise === false) {
    const led = supplierLedgerBills(ctx);
    out.source = sourceLine(ctx) + ' Worked out from each supplier\'s purchases and payments.';
    out.note = SRC(ctx) + ' doesn\'t keep these suppliers\' bills one by one, so each supplier\'s payments were matched to their oldest purchases first; what is left is what you owe. "Days late" counts from when you usually pay that supplier, not a due date in Tally.' +
      (led && led.advances >= 1 ? ' Separately, ' + inr(led.advances) + ' was paid ahead to suppliers and isn\'t netted off.' : '');
  }
  return out;
}

/* ---------------- 4. one customer or vendor ---------------- */

function resolveParty(ctx, q) {
  const names = new Map();
  const bump = (n, v) => { if (!n) return; const k = norm(n); const e = names.get(k) || { name: n, vol: 0 }; e.vol += v; names.set(k, e); };
  for (const r of ctx.rows) bump(r.party, r.total);
  for (const b of ctx.bills) bump(b.party_name, Math.abs(num(b.closing_balance)));
  const qn = norm(q);
  const all = [...names.values()];
  const exact = all.find((e) => norm(e.name) === qn);
  if (exact) return { match: exact.name, others: [] };
  const f = matcher(q);
  let hits = all.filter((e) => f(e.name));
  if (!hits.length) {
    // Loose: any word of 3+ letters.
    const words = qn.split(' ').filter((w) => w.length >= 3);
    hits = all.filter((e) => words.some((w) => (' ' + norm(e.name) + ' ').includes(' ' + w)));
  }
  hits.sort((x, y) => y.vol - x.vol);
  if (!hits.length) return { match: null, others: [] };
  return { match: hits[0].name, others: hits.slice(1, 6).map((e) => e.name) };
}

function partyProfile(ctx, args) {
  const q = String((args && (args.name || args.party)) || '').trim();
  if (!q) return { error: 'Say whose story you want: a customer or vendor name.' };
  const res = resolveParty(ctx, q);
  if (!res.match) return { found: false, note: `No customer or vendor in your ${BOOKS(ctx)} matches "${q}". Check the spelling or try part of the name.` };
  const key = norm(res.match);
  const mine = ctx.rows.filter((r) => norm(r.party) === key);
  const fy = resolvePeriod('this_fy', ctx.now);
  const out = { source: sourceLine(ctx), name: res.match };
  if (res.others.length) out.also_matched = res.others;

  const sales = mine.filter((r) => r.kind === 'sales' || r.kind === 'credit_note');
  const purchases = mine.filter((r) => r.kind === 'purchase' || r.kind === 'debit_note');
  out.role = sales.length && purchases.length ? 'customer and vendor' : purchases.length ? 'vendor' : 'customer';

  if (sales.length || ctx.bills.some((b) => b.direction !== 'payable' && norm(b.party_name) === key)) {
    const t = sumRows(sales.filter((r) => inPeriod(r, fy)));
    const allT = sumRows(ctx.rows.filter((r) => inPeriod(r, fy)));
    const ranks = byNet(ctx.rows.filter((r) => inPeriod(r, fy)));
    const rank = ranks.findIndex((x) => norm(x.party) === key);
    const inv = sales.filter((r) => r.kind === 'sales');
    const days = [...new Set(inv.map((r) => r.day))].sort();
    const gaps = days.slice(1).map((d, i) => (Date.parse(d) - Date.parse(days[i])) / DAY);
    const med = gaps.length ? gaps.slice().sort((x, y) => x - y)[Math.floor(gaps.length / 2)] : null;
    const lastInv = inv[inv.length - 1];
    const items = new Map();
    let margin = 0, marginKnown = 0;
    for (const r of sales) for (const it of r.items) {
      const s = r.kind === 'credit_note' ? -1 : 1, val = it.abs_amount != null ? num(it.abs_amount) : Math.abs(num(it.amount)), qty = num(it.qty);
      const g = items.get(it.item) || { item: it.item, qty: 0, value: 0 };
      g.qty += s * qty; g.value += s * val; items.set(it.item, g);
      const c = ctx.unitCost(it.item);
      if (c.cost != null) { margin += s * (val - qty * c.cost); marginKnown += s * val; }
    }
    const months = [...new Set(sales.map((r) => r.mk))].sort();
    out.as_customer = {
      sales_this_fy_before_gst: inr(t.net_sales),
      share_of_your_sales: pctStr(pctOf(t.net_sales, allT.net_sales)),
      rank_among_customers: rank >= 0 ? rank + 1 : null,
      invoices: inv.length,
      last_invoice: lastInv ? { date: dayStr(lastInv.dt, true), amount: inr(lastInv.total), number: lastInv.number } : null,
      days_since_last_invoice: lastInv ? Math.round((ctx.today - lastInv.dt) / DAY) : null,
      usually_orders_every: med != null ? Math.round(med) + ' days' : null,
      returns: inr(t.returns),
      by_month: months.map((mk) => ({ month: monthLabel(mk), sales: inr(sumRows(sales.filter((r) => r.mk === mk)).net_sales) })),
      top_items: [...items.values()].sort((x, y) => y.value - x.value).slice(0, 6).map((g) => ({ item: g.item, qty: Math.round(g.qty), sales: inr(g.value), avg_price: g.qty > 0 ? inr(g.value / g.qty) : null })),
      estimated_margin_on_items: marginKnown > 0 ? inr(margin) + ' (' + pctStr(pctOf(margin, marginKnown)) + ')' : null
    };
    const bills = billRows(ctx, 'receivable').filter((b) => norm(b.party) === key);
    const owed = bills.reduce((s, b) => s + b.amount, 0);
    const receipts = mine.filter((r) => r.kind === 'receipt');
    const paidIn = partyMoney(ctx.rows, key, 1);
    const lastIn = paidIn[paidIn.length - 1], lastRec = lastIn && lastIn.r;
    const cust = (ctx.analytics.customers || []).find((c) => norm(c.party) === key);
    const tallyBook = isTallyBook(ctx);
    out.owes_you = {
      total: inr(owed), overdue: inr(bills.filter((b) => b.late > 0).reduce((s, b) => s + b.amount, 0)),
      oldest_bill_days_late: bills.reduce((m, b) => Math.max(m, b.late), 0),
      ageing: ageing(bills),
      open_bills: bills.sort((x, y) => y.late - x.late).slice(0, 8).map((b) => ({ bill: b.ref, dated: dayStr(b.date, true), amount: inr(b.amount), days_late: b.late > 0 ? b.late : 0 })),
      paid_you_this_fy: inr(paidIn.filter((x) => inPeriod(x, fy)).reduce((s, x) => s + x.amount, 0)),
      last_payment: lastIn ? { date: dayStr(lastIn.dt, true), amount: inr(lastIn.amount) } : null,
      days_to_pay: cust && cust.dso_days != null ? Math.round(cust.dso_days) + ' days (last 90 days)' : null
    };
    const hab = require('./usualPay').forParty(ctx, res.match);
    if (hab) out.owes_you.usually_pays_in = hab.days + ' days from the bill (last six months)' + (hab.now != null && Math.abs(hab.now - hab.was) >= 5 ? `; ${hab.now} days lately, ${hab.was} before that` : '');
    if (!tallyBook) {
      // Zoho Books / Odoo: invoices, not bills, and which invoice each recent payment cleared. Tally unchanged.
      const o = out.owes_you;
      o.oldest_invoice_days_late = o.oldest_bill_days_late; delete o.oldest_bill_days_late;
      o.open_invoices = o.open_bills.map(({ bill, ...b }) => Object.assign({ invoice: bill }, b)); delete o.open_bills;
      if (lastRec && lastRec.settles) o.last_payment.cleared = clearedLine(lastRec);
      const recent = receipts.filter((r) => r.settles).slice(-5).reverse();
      if (recent.length) o.recent_payments = recent.map((r) => inr(r.total) + ' on ' + dayStr(r.dt, true) + ' ' + clearedLine(r));
      // Re-ordered so the keys read in the same order as before, with the new names in place.
      out.owes_you = { total: o.total, overdue: o.overdue, oldest_invoice_days_late: o.oldest_invoice_days_late, ageing: o.ageing, open_invoices: o.open_invoices,
        paid_you_this_fy: o.paid_you_this_fy, last_payment: o.last_payment, ...(o.recent_payments ? { recent_payments: o.recent_payments } : {}), days_to_pay: o.days_to_pay };
    }
  }
  if (purchases.length || ctx.bills.some((b) => b.direction === 'payable' && norm(b.party_name) === key)) {
    const t = sumRows(purchases.filter((r) => inPeriod(r, fy)));
    const last = purchases[purchases.length - 1];
    const items = new Map();
    for (const r of purchases) for (const it of r.items) {
      const s = r.kind === 'debit_note' ? -1 : 1, val = it.abs_amount != null ? num(it.abs_amount) : Math.abs(num(it.amount));
      const g = items.get(it.item) || { item: it.item, qty: 0, value: 0 };
      g.qty += s * num(it.qty); g.value += s * val; items.set(it.item, g);
    }
    const bills = billRows(ctx, 'payable').filter((b) => norm(b.party) === key);
    const paid = partyMoney(ctx.rows, key, -1);
    const lastOut = paid[paid.length - 1], lastPaid = lastOut && lastOut.r;
    out.as_vendor = {
      bought_this_fy: inr(t.purchases + t.direct + t.opex),
      bills: purchases.filter((r) => r.kind === 'purchase').length,
      last_bill: last ? { date: dayStr(last.dt, true), amount: inr(last.total) } : null,
      top_items: [...items.values()].sort((x, y) => y.value - x.value).slice(0, 6).map((g) => ({ item: g.item, qty: Math.round(g.qty), value: inr(g.value), avg_cost: g.qty > 0 ? inr(g.value / g.qty) : null })),
      you_owe: inr(bills.reduce((s, b) => s + b.amount, 0)),
      overdue: inr(bills.filter((b) => b.late > 0).reduce((s, b) => s + b.amount, 0)),
      // Bill by bill, the way a customer's invoices are listed (1 Nov 2026: "I can't list each bill").
      open_bills: bills.slice().sort((x, y) => y.late - x.late).slice(0, 8).map((b) => ({ bill: b.ref, dated: dayStr(b.date, true), amount: inr(b.amount), days_late: b.late > 0 ? b.late : 0 })),
      paid_them_this_fy: inr(paid.filter((x) => inPeriod(x, fy)).reduce((s, x) => s + x.amount, 0)),
      last_paid: lastOut ? { date: dayStr(lastOut.dt, true), amount: inr(lastOut.amount) } : null
    };
    // Zoho Books: which bill the last payment cleared (Tally vouchers carry no link, so nothing changes there).
    if (lastPaid && lastPaid.settles && out.as_vendor.last_paid) out.as_vendor.last_paid.cleared = clearedLine(lastPaid);
  }
  // Payments to someone who isn't a vendor on a bill (salary, commission agents, rent).
  if (!out.as_customer && !out.as_vendor) {
    const paid = mine.filter((r) => r.kind === 'payment' || r.kind === 'journal');
    out.payments = { this_fy: inr(paid.filter((r) => inPeriod(r, fy)).reduce((s, r) => s + r.total, 0)), entries: paid.length, last: paid.length ? { date: dayStr(paid[paid.length - 1].dt, true), amount: inr(paid[paid.length - 1].total) } : null };
  }
  return out;
}

/** "Cash" on a counter sale is many buyers, not one. */
function isCounter(ctx, party) {
  const b = ctx.cls(party);
  return b === 'cash' || b === 'bank' || norm(party) === norm('(no party)') || /^(cash|cash (sales?|a\/?c|account)|counter sales?|walk.?in.*)$/i.test(String(party || '').trim());
}
function byNet(rows) {
  const m = new Map();
  for (const r of rows) {
    if (r.kind !== 'sales' && r.kind !== 'credit_note') continue;
    const k = norm(r.party || '(no party)');
    const g = m.get(k) || { party: r.party || '(no party)', net: 0, last: null, days: new Set(), months: new Set() };
    g.net += r.sales - r.returns;
    if (r.kind === 'sales') { g.days.add(r.day); g.months.add(r.mk); if (!g.last || r.dt > g.last) g.last = r.dt; }
    m.set(k, g);
  }
  return [...m.values()].sort((x, y) => y.net - x.net);
}

/* ---------------- 5. products ---------------- */

function productStats(ctx, per) {
  const m = new Map();
  for (const r of ctx.rows) {
    if (!inPeriod(r, per) || (r.kind !== 'sales' && r.kind !== 'credit_note')) continue;
    const s = r.kind === 'credit_note' ? -1 : 1;
    for (const it of r.items) {
      const g = m.get(it.item) || { item: it.item, unit: it.unit || null, qty: 0, value: 0, zeroQty: 0, customers: new Map() };
      const val = it.abs_amount != null ? num(it.abs_amount) : Math.abs(num(it.amount));
      g.qty += s * num(it.qty); g.value += s * val;
      if (s > 0 && val === 0 && num(it.qty) > 0) g.zeroQty += num(it.qty);
      if (r.party) { const c = g.customers.get(r.party) || { qty: 0, value: 0 }; c.qty += s * num(it.qty); c.value += s * val; g.customers.set(r.party, c); }
      m.set(it.item, g);
    }
  }
  const salesOnlyItems = new Set((ctx.book.item_master || []).filter((x) => x && x.sales_only).map((x) => x.item));
  return [...m.values()].map((g) => {
    const c = ctx.unitCost(g.item);
    const price = g.qty > 0 ? g.value / g.qty : null;
    const margin = c.cost != null ? g.value - g.qty * c.cost : null;
    const flags = [];
    if (c.cost != null && price != null && price < c.cost) flags.push(price < 0.25 * c.cost ? 'price far below cost: check the unit (pack vs piece) or a free scheme' : 'sold below cost');
    if (g.zeroQty > 0) flags.push(Math.round(g.zeroQty) + ' given free (zero price)');
    if (c.basis === 'assembly') flags.push('kit you assemble: cost = its parts');
    if (c.basis === 'item master') flags.push(`cost from your ${SRC(ctx)} item list, not from bills`);
    if (margin != null && g.value > 0 && margin / g.value > 0.9) flags.push('margin looks too high: the purchase unit may differ from the selling unit');
    if (c.cost == null && salesOnlyItems.has(g.item)) flags.push(`sales-only item in your ${SRC(ctx)} item list (a service or catch-all line), so it has no purchase cost`);
    else if (c.cost == null) flags.push(ctx.book.no_production_entries ? 'no cost known (never purchased in the synced period, and no purchase rate on the item list)' : 'no cost known (never purchased or assembled in the synced period)');
    return { g, price, cost: c.cost, basis: c.basis, margin, marginPct: margin != null ? pctOf(margin, g.value) : null, flags };
  });
}

function products(ctx, args) {
  const a = args || {};
  const per = resolvePeriod(a.period || 'this_fy', ctx.now);
  const stats = productStats(ctx, per);
  if (!stats.length) return { source: sourceLine(ctx), note: ctx.rows.some((r) => r.items.length) ? 'No items sold in ' + per.label + '.' : isTallyBook(ctx) && ctx.rows.some((r) => r.kind === 'sales')
    ? 'The sales entries in Tally carry no items or quantities, only amounts, so there are no product figures to give. They appear once sales are entered with stock items.'
    : SRC(ctx) + ' hasn\'t sent item lines yet, so product figures aren\'t available.' };
  const fmt = (s) => ({ item: s.g.item, sold: Math.round(s.g.qty).toLocaleString('en-IN') + (s.g.unit ? ' ' + s.g.unit.toLowerCase() : ''), sales: inr(s.g.value), avg_price: s.price != null ? inr(s.price) : null, avg_cost: s.cost != null ? inr(s.cost) : null, margin: s.margin != null ? inr(s.margin) : null, margin_pct: s.marginPct != null ? pctStr(s.marginPct) : null, flags: s.flags.length ? s.flags : undefined });

  if (a.name) {
    const f = matcher(a.name);
    const hit = stats.filter((s) => f(s.g.item)).sort((x, y) => y.g.value - x.g.value);
    if (!hit.length) return { found: false, note: `No item sold in ${per.label} matches "${a.name}".` };
    const s = hit[0];
    const cust = [...s.g.customers.entries()].map(([party, c]) => ({ customer: party, qty: Math.round(c.qty), sales: inr(c.value), avg_price: c.qty > 0 ? inr(c.value / c.qty) : null, _p: c.qty > 0 ? c.value / c.qty : null, _v: c.value }))
      .sort((x, y) => y._v - x._v);
    const prices = cust.map((c) => c._p).filter((p) => p != null && p > 0);
    const b = ctx.bought[s.g.item];
    const k = ctx.assembled[s.g.item];
    const months = new Map();
    for (const r of ctx.rows) {
      if (!inPeriod(r, per) || (r.kind !== 'sales' && r.kind !== 'credit_note')) continue;
      for (const it of r.items) if (it.item === s.g.item) { const mm = months.get(r.mk) || { qty: 0, value: 0 }; const sg = r.kind === 'credit_note' ? -1 : 1; mm.qty += sg * num(it.qty); mm.value += sg * (it.abs_amount != null ? num(it.abs_amount) : Math.abs(num(it.amount))); months.set(r.mk, mm); }
    }
    return {
      source: sourceLine(ctx), period: per.label, ...fmt(s),
      also_matched: hit.slice(1, 5).map((x) => x.g.item),
      by_month: [...months.entries()].sort().map(([mk, mm]) => ({ month: monthLabel(mk), qty: Math.round(mm.qty), sales: inr(mm.value) })),
      customers: cust.slice(0, 8).map((c) => ({ customer: c.customer, qty: c.qty, sales: c.sales, avg_price: c.avg_price })),
      price_range: prices.length > 1 ? inr(Math.min(...prices)) + ' to ' + inr(Math.max(...prices)) + ' per unit across customers' : undefined,
      bought_from: b ? Object.entries(b.vendors).sort((x, y) => y[1].value - x[1].value).slice(0, 4).map(([v, x]) => ({ vendor: v, qty: Math.round(x.qty), avg_cost: x.qty > 0 ? inr(x.value / x.qty) : null })) : undefined,
      made_from: k ? Object.values(k.components).sort((x, y) => y.value - x.value).slice(0, 8).map((c) => ({ part: c.item, qty: Math.round(c.qty), value: inr(c.value) })) : undefined,
      cost_basis: s.basis === 'purchases' ? 'average purchase price over the synced year' : s.basis === 'assembly' ? 'cost of the parts in your Manufacturing Journals'
        : s.basis === 'item master' ? `cost from your ${SRC(ctx)} item list, not from bills` : 'unknown',
      coverage_note: coverageNote(ctx)
    };
  }

  const sort = String(a.sort || 'sales');
  const top = Math.max(1, Math.min(30, parseInt(a.top, 10) || 10));
  const total = stats.reduce((t, s) => t + s.g.value, 0);
  // Margin rankings ignore tiny items, or a ₹2,000 one-off tops the list. "Tiny" is against the sales that have a
  // cost: big uncosted lines (Zoho's "Consulting", "Goods": ₹2.5 Cr) raised the bar so only 2 of 8 costed items
  // ranked and Margyn said "only two items have a known cost" (1 Nov 2026).
  const costedTotal = stats.reduce((t, s) => t + (s.margin != null ? s.g.value : 0), 0);
  const floor = Math.max(25000, 0.003 * (isTallyBook(ctx) ? total : costedTotal));   // Tally unchanged
  const big = (s) => s.g.value >= floor;
  let list;
  switch (sort) {
    case 'margin_pct': list = stats.filter((s) => s.marginPct != null && big(s)).sort((x, y) => y.marginPct - x.marginPct); break;
    case 'lowest_margin_pct': list = stats.filter((s) => s.marginPct != null && big(s)).sort((x, y) => x.marginPct - y.marginPct); break;
    case 'margin': list = stats.filter((s) => s.margin != null).sort((x, y) => y.margin - x.margin); break;
    case 'below_cost': list = stats.filter((s) => s.margin != null && s.margin < 0).sort((x, y) => x.margin - y.margin); break;
    case 'no_cost': list = stats.filter((s) => s.cost == null).sort((x, y) => y.g.value - x.g.value); break;
    case 'qty': list = stats.slice().sort((x, y) => y.g.qty - x.g.qty); break;
    default: list = stats.slice().sort((x, y) => y.g.value - x.g.value);
  }
  const known = stats.filter((s) => s.margin != null);
  const mk = known.reduce((t, s) => t + s.margin, 0), mv = known.reduce((t, s) => t + s.g.value, 0);
  return {
    source: sourceLine(ctx), period: per.label, sorted_by: sort,
    items_sold: stats.length, total_item_sales: inr(total),
    overall_item_margin: mv ? inr(mk) + ' (' + pctStr(pctOf(mk, mv)) + ') on ' + inr(mv) + ' of sales with a known cost' : null,
    // Goods bought against goods sold only. The business's own gross margin also carries freight and items without a cost.
    whole_business_gross_margin: (() => {
      const y = resolvePeriod('this_fy', ctx.now), p = (ctx.analytics || {}).period;
      const g = p && (p.gross_margin_pct_after_stock != null ? p.gross_margin_pct_after_stock : p.gross_margin_pct_pre_stock);
      if (g == null || per.label !== y.label) return undefined;
      const rest = total - mv;
      return pctStr(g) + ' this year, with freight and other direct costs' + (rest >= 1 ? ` and the ${inr(rest)} of items with no known cost` : '') + ' counted. Quote this one for how the business earns; the item margin only compares items.';
    })(),
    items: list.slice(0, top).map(fmt),
    items_with_cost: stats.filter((s) => s.margin != null).length,
    left_out_as_small: /margin_pct$/.test(sort) && stats.some((s) => s.marginPct != null && !big(s))
      ? `${stats.filter((s) => s.marginPct != null && !big(s)).length} costed items sold under ${inr(floor)} are left out of this ranking; ask for one by name.` : undefined,
    cost_note: ctx.book.no_production_entries
      ? `Cost per unit = average purchase price over the synced year, else the purchase rate on your ${SRC(ctx)} item list. ${SRC(ctx)} has no production entries, so kits you assemble aren't costed from their parts. Stock bought before the synced year isn't costed.`
      : 'Cost per unit = average purchase price over the synced year; for kits you assemble, the cost of the parts from Manufacturing Journals. Stock bought before the synced year isn\'t costed.',
    coverage_note: coverageNote(ctx)
  };
}

/** Zoho Books item lines fill in newest first over a few nights: say which dates are whole yet. */
function coverageNote(ctx) {
  const c = ctx.book && ctx.book.item_coverage;
  if (!c || !(c.pending > 0)) return undefined;
  return `Item lines are still coming in from ${SRC(ctx)} (${c.read.toLocaleString('en-IN')} of ${c.documents.toLocaleString('en-IN')} documents read, newest first)` +
    (c.complete_after ? `, so item figures are complete only after ${dayStr(new Date(c.complete_after + 'T00:00:00Z'))}.` : '.');
}

/* ---------------- 6. cash, loans, interest, GST ---------------- */

/**
 * An overdraft, cash credit or loan the business owes (the Borrowing list, the cash flow statement and the
 * borrowing history all use this one test). Judged by the ledger's group (and only for balance-sheet ledgers),
 * so "INTEREST ON OD" is never a loan; "Loans & Advances (Asset)" is money lent out, not borrowed.
 */
function isBorrowing(ctx, l) {
  const b = ctx.cls(l.name);
  if (b === 'bank_od') return true;
  if (A.PL_BUCKETS.includes(b) || b === 'debtor' || b === 'creditor' || b === 'tax') return false;
  if (/advance|\(\s*asset|\basset\b/i.test(l.parent || '')) return false;
  return /\b(o\.?\s?d|overdraft|cash\s*credit|loans?)\b/i.test(l.parent || '') || (b === 'bank' && /\b(o\.?\s?d|overdraft|cash\s*credit)\b/i.test(l.name));
}

/**
 * Do the ledger balances agree with the entries synced so far? For every ledger with an opening and a closing
 * balance: Tally's balance minus (opening + this balance period's entries), debit positive. A sync sends the
 * balances first and the entries after (tally-agent runFullSync), and a voucher step that stops early still ends
 * with the health report, so for a while the balances can already show a payment whose entry hasn't arrived
 * (Care Hygiene, 16 Nov 2026: cash "down ₹27.6 L" with no money out, then "up ₹25.4 L" with no money in and a
 * customer's balance "fell with no receipt"). Some ledgers never tie exactly (history kept elsewhere), so callers
 * compare a gap with the same ledger's gap at the last read that agreed, not with zero (watchBrief.snapshot).
 * Returns { from, money: [[name, gap]] for bank, cash, overdraft and loan ledgers, all: Map(name -> gap) }.
 */
function ledgerTie(ctx) {
  const an = ctx.analytics || {};
  const bs = (an.quality || {}).balance_sign || {};
  const eff = bs.effective || (!bs.convention || bs.convention === 'unknown' ? 'opposite' : bs.convention);
  const debitPos = (b) => (eff === 'same' ? -num(b) : num(b));
  // The balance period starts where the current year's Tally file does (as dataCompleteness reads it), else at
  // the period the analytics found, else at this financial year.
  const files = (ctx.book && ctx.book.files) || {};
  const curFile = Array.isArray(files.files) && files.files.length > 1 ? files.files.find((f) => f && f.name === files.current) : null;
  const from = (curFile && /^\d{4}-\d{2}-\d{2}$/.test(String(curFile.from || '')) ? curFile.from : null)
    || ((an.quality || {}).balances_period || {}).from || isoDay(resolvePeriod('this_fy', ctx.now).from);
  const move = new Map();
  for (const r of ctx.rows) { if (r.day < from) continue; for (const l of r.lines) { const k = nameKey(l.ledger); move.set(k, (move.get(k) || 0) + l.amount); } }
  // An account is proven when Tally's own opening for the balance's period plus the entries since is its balance: nothing
  // is missing on either side, whatever an earlier read said. Balances Margyn brought forward itself prove nothing.
  const ours = (ctx.asOfGuard && ctx.asOfGuard.decision) === 'rolled_forward';
  const money = [], all = new Map(), proven = new Set(), since = new Map();
  const movedSince = (day) => {
    if (day === from) return move;
    if (!since.has(day)) { const m = new Map(); for (const r of ctx.rows) if (r.day >= day) for (const l of r.lines) { const k = nameKey(l.ledger); m.set(k, (m.get(k) || 0) + l.amount); } since.set(day, m); }
    return since.get(day);
  };
  for (const l of ctx.ledgers) {
    if (!l || !l.name || l.opening_balance == null || l.closing_balance == null || l.history_only) continue;
    if (!ours && !l.unsettled) {
      const own = l.period_opening_balance != null && l.period_from;
      const open = own ? l.period_opening_balance : l.opening_balance, m = movedSince(own ? String(l.period_from).slice(0, 10) : from);
      if (Math.abs(debitPos(l.closing_balance) - (debitPos(open) - (m.get(nameKey(l.name)) || 0))) <= 1) proven.add(l.name);
    }
    const gap = Math.round(debitPos(l.closing_balance) - (debitPos(l.opening_balance) - (move.get(nameKey(l.name)) || 0)));
    all.set(l.name, gap);
    const b = ctx.cls(l.name);
    if (b === 'bank' || b === 'cash' || b === 'bank_od' || isBorrowing(ctx, l) || (/sweep/i.test(l.name) && /deposit/i.test(l.parent || ''))) money.push([l.name, gap]);
  }
  return { from, money, all, proven };
}

/** Sales this year, and not a rupee of output GST on them: a composition dealer, exempt goods, or GST never booked. */
function noGstOnSales(ctx) {
  if (ctx._noGst !== undefined) return ctx._noGst;
  const from = isoDay(resolvePeriod('this_fy', ctx.now).from);
  let sales = 0, out = 0;
  for (const r of ctx.rows) if (r.day >= from) { sales += r.sales; out += Math.abs(r.tax_out); }
  return (ctx._noGst = sales > 0 && out < 1);
}
const compositionSales = (ctx) => ctx.rows.some((r) => r.sales > 0 && r.lines.some((l) => l.bucket === 'sales' && /composition/i.test(l.ledger)));

function cashAndDebt(ctx) {
  const an = ctx.analytics;
  // The same reading of balance signs as the Margin page (the books' declared convention when the data can't tell).
  const bs = (an.quality || {}).balance_sign || {};
  const eff = bs.effective || (!bs.convention || bs.convention === 'unknown' ? 'opposite' : bs.convention);
  const debitPos = (b) => (eff === 'same' ? -num(b) : num(b));
  const move = new Map();
  for (const r of ctx.rows) for (const l of r.lines) { const k = nameKey(l.ledger); move.set(k, (move.get(k) || 0) + l.amount); }
  const balanceOf = (l) => {
    if (l.closing_balance != null) return { v: debitPos(l.closing_balance), how: 'Tally' };
    if (l.opening_balance != null) return { v: debitPos(l.opening_balance) - (move.get(nameKey(l.name)) || 0), how: 'opening + entries' };
    return null;
  };
  const isLoan = (l) => isBorrowing(ctx, l);
  const cashL = [], loans = [];
  for (const l of ctx.ledgers) {
    const b = ctx.cls(l.name);
    const sweep = /sweep/i.test(l.name) && /deposit/i.test(l.parent || '');
    if (isLoan(l) && !sweep) { const bal = balanceOf(l); if (b === 'bank' && bal && bal.v >= 1) { cashL.push({ name: l.name, balance: bal.v, how: bal.how }); continue; } if (bal && Math.abs(bal.v) >= 1) loans.push({ name: l.name, group: l.parent, owed: -bal.v, how: bal.how }); continue; }
    if (b === 'bank' || b === 'cash' || sweep) { const bal = balanceOf(l); if (bal && Math.abs(bal.v) >= 1) cashL.push({ name: l.name, balance: bal.v, how: bal.how }); }
  }
  cashL.sort((x, y) => y.balance - x.balance);
  loans.sort((x, y) => y.owed - x.owed);
  const fy = resolvePeriod('this_fy', ctx.now);
  const interest = new Map();
  for (const r of ctx.rows) {
    if (!inPeriod(r, fy)) continue;
    for (const l of r.lines) if (/interest/i.test(l.ledger) && !A.TAX_INTEREST.test(l.ledger) && (l.bucket === 'opex' || l.bucket === 'direct_expense' || l.bucket === 'other_income')) interest.set(l.ledger, (interest.get(l.ledger) || 0) - l.amount);
  }
  // An interest ledger filed under income in Tally ("INTEREST ON OD" in Indirect Incomes) is still a cost when
  // money goes out on it. Count it when it's a net cost this year; real interest earned (sweep interest) stays out.
  const misfiled = [];
  for (const [k, v] of [...interest.entries()]) {
    const isIncomeGroup = ctx.cls(k) === 'other_income';
    if (isIncomeGroup && v > 0) misfiled.push(k);
    if (v <= 0) interest.delete(k);
  }
  const interestTotal = [...interest.values()].reduce((a, b) => a + b, 0);
  const cur = isoDay(ctx.today).slice(0, 7);
  const lastGst = (an.gst_estimate || []).filter((g) => g.month < cur).slice(-1)[0];
  const out = {
    source: sourceLine(ctx),
    cash_and_bank_total: an.cash ? inr(an.cash.total) : inr(cashL.reduce((s, c) => s + c.balance, 0)),
    accounts: cashL.slice(0, 10).map((c) => ({ account: c.name, balance: inr(c.balance) })),
    loans_and_overdraft: loans.filter((x) => x.owed >= 1).slice(0, 8).map((x) => ({ account: x.name, owed: inr(x.owed), group: x.group || undefined, worked_out_as: x.how === 'Tally' ? undefined : 'opening balance + this year\'s entries' })),
    // A loan account that stands the other way round (more paid into it than was borrowed) is owed to the business.
    ...(loans.some((x) => x.owed <= -1) ? { owed_to_you_on_loan_accounts: loans.filter((x) => x.owed <= -1).slice(0, 8).map((x) => ({ account: x.name, amount: inr(-x.owed) })) } : {}),
    total_borrowed: loans.length ? inr(loans.reduce((s, x) => s + Math.max(0, x.owed), 0)) : inr(0),
    interest_paid_this_fy: inr(interestTotal),
    interest_by_ledger: [...interest.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k, v]) => ({ ledger: k, amount: inr(v) }))
  };
  // The same figures as numbers, for Margyn Watch's day-on-day comparisons. Not enumerable, so tool answers are unchanged.
  Object.defineProperty(out, 'raw', { enumerable: false, value: {
    cash: an.cash ? num(an.cash.total) : cashL.reduce((s, c) => s + c.balance, 0),
    borrowed: loans.reduce((s, x) => s + Math.max(0, x.owed), 0), lent: loans.reduce((s, x) => s + Math.max(0, -x.owed), 0), interest_this_fy: interestTotal } });
  if (lastGst) {
    const [y, m] = lastGst.month.split('-').map(Number);
    const due = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 20));
    out.gst_estimate = { month: monthLabel(lastGst.month), output_tax: inr(lastGst.output_tax), input_tax: inr(lastGst.input_tax), net_payable: inr(lastGst.net_payable_estimate), usual_due_date: dayStr(due, true), note: `Estimate from the tax ledgers in ${SRC(ctx)}, not the GST portal. Your CA files the actual return.` };
  }
  if (isTallyBook(ctx) && noGstOnSales(ctx) && (an.gst_estimate || []).some((g) => Math.abs(num(g.input_tax)) >= 1)) {
    const paid = (an.gst_estimate || []).filter((g) => g.month >= isoDay(fy.from).slice(0, 7)).reduce((s, g) => s + num(g.input_tax), 0);
    delete out.gst_estimate;
    out.gst = `No GST is charged on sales in Tally this year (${compositionSales(ctx) ? 'they are booked as composition sales' : 'nothing is booked to an output tax ledger'}), so Margyn can't estimate GST payable; don't read this as ₹0 due or as a refund.` + (paid >= 1 ? ` GST on purchases booked to tax ledgers this year: ${inr(paid)}.` : '') + ' Your CA has the figure for the return.';
  }
  if (!isTallyBook(ctx)) {
    // Zoho Books / Odoo with no GST on any entry this year: say so, never "GST payable ₹0" (31 Oct: the test org isn't GST-registered).
    const fyGst = (an.gst_estimate || []).filter((g) => g.month >= isoDay(fy.from).slice(0, 7));
    if (!fyGst.some((g) => Math.abs(num(g.output_tax)) >= 1 || Math.abs(num(g.input_tax)) >= 1)) {
      delete out.gst_estimate;
      out.gst = `No GST is booked in ${SRC(ctx)} this financial year (output and input tax are both ₹0), so GST may not be set up there. Margyn can't estimate GST payable; don't read this as ₹0 due.`;
    }
    // TDS / TCS: balance-sheet accounts, read from the books system's own balances.
    const tds = ctx.book && ctx.book.tds;
    if (tds) {
      const side = (k) => tds.filter((t) => t.side === k);
      const sum = (xs) => xs.reduce((s, t) => s + t.balance, 0);
      out.tds = {
        deducted_by_customers: { total: inr(sum(side('deducted_by_customers'))), accounts: side('deducted_by_customers').map((t) => ({ account: t.account, balance: inr(t.balance), ...(t.note ? { note: t.note } : {}) })), note: 'Customers paid you less and deposited this as tax for you: claim it against your income tax (check it shows in Form 26AS).' },
        deducted_by_you: { total: inr(sum(side('deducted_by_you'))), accounts: side('deducted_by_you').map((t) => ({ account: t.account, balance: inr(t.balance) })), note: 'You held this back from suppliers and must deposit it with the government by the 7th of the next month.' },
        source: `Balances of the TDS/TCS accounts in ${SRC(ctx)} as of the last sync.`
      };
    }
  }
  const later = (ctx.future || []).filter((v) => !v.is_cancelled && (v.entries || []).some((e) => e && ['bank', 'cash', 'bank_od'].includes(ctx.cls(e.ledger))));
  if (later.length) {
    const tot = later.reduce((t, v) => t + Math.abs(num(v.amount)), 0);
    out.entered_for_later_dates = {
      total: inr(tot), count: later.length,
      note: 'Already entered in ' + SRC(ctx) + ' with a future date (for example loan EMIs entered in advance). Not taken out of today\'s balances; they will be on their dates.',
      items: later.slice(0, 12).map((v) => ({ date: dayStr(A.parseDate(v.date), true), amount: inr(Math.abs(num(v.amount))), what: v.narration ? String(v.narration).slice(0, 60) : v.voucher_type }))
    };
  }
  out.notes = [
    'Balances use the figure ' + SRC(ctx) + ' sent where there is one; otherwise the opening balance plus this year\'s entries.',
    later.length ? 'Balances are as of today: entries ' + SRC(ctx) + ' already has for later dates are not counted yet.' : null,
    misfiled.length ? misfiled.join(', ') + ' is filed under income in ' + SRC(ctx) + ' but is interest you paid, so it\'s counted here. Worth asking your accountant to move it under expenses.' : null,
    loans.some((x) => /o\.?\s?d|overdraft|cash credit/i.test(x.name + ' ' + (x.group || ''))) ? 'The business runs on an overdraft. Margyn doesn\'t know the overdraft limit, so it can\'t say how much headroom is left; cash alone understates what you can draw.' : null
  ].filter(Boolean);
  return out;
}

/* ---------------- 7. what deserves attention ---------------- */

const SEV = { high: 3, medium: 2, low: 1 };

/** Customers who paid in the last `days` days: nameKey -> their latest receipt. */
/**
 * Last month's GST: the books' estimate, less what has gone out as GST since the month began. One figure for the
 * alert and the update's "this week" line; paid means it stops being asked for.
 */
function gstDue(ctx) {
  if (noGstOnSales(ctx)) return null;
  const mk = isoDay(ctx.today).slice(0, 7);
  const g = ((ctx.analytics || {}).gst_estimate || []).filter((x) => x.month < mk).slice(-1)[0];
  if (!g || !(num(g.net_payable_estimate) > 0)) return null;
  const [y, m] = g.month.split('-').map(Number);
  const due = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 20));
  if (isoDay(due).slice(0, 7) !== mk) return null;   // an older month: nothing newer in the books to go by
  const { cashEvents } = require('./cashFlowModel');
  const paid = cashEvents(ctx, ctx.rows.filter((r) => r.mk === mk && r.dt <= ctx.today), { overdraft: true })
    .filter((e) => e.category === 'tax' && e.amount < 0 && !A.NOT_GST.test(e.ledger || '')).reduce((t, e) => t - e.amount, 0);
  const estimate = num(g.net_payable_estimate);
  return { month: g.month, estimate, paid, left_to_pay: Math.max(0, estimate - paid), due, days_left: Math.round((due - ctx.today) / DAY) };
}
function recentReceipts(ctx, days) {
  const from = addDays(ctx.today, -days), out = new Map();
  for (const r of ctx.rows) {
    if (r.dt < from || !r.moved) continue;
    // Every customer on the receipt, not only the first one named.
    const by = new Map();
    for (const l of r.lines) if (l.bucket === 'debtor') { const k = norm(l.ledger); by.set(k, (by.get(k) || 0) + l.amount); }
    for (const [k, a] of by) { if (a < 0.5) continue; const p = out.get(k); if (!p || r.dt > p.dt) out.set(k, { dt: r.dt, amount: a }); else if (r.day === isoDay(p.dt)) p.amount += a; }
  }
  return out;
}
/**
 * Customers with money more than a month late, most urgent first. Score = each late bill's amount weighted by
 * how late it is (capped at six months), so age counts as much as size.
 */
function lateRanking(recvBills, recentPay) {
  const m = new Map();
  for (const b of recvBills) {
    if (b.late <= 0) continue;
    const k = norm(b.party);
    const g = m.get(k) || { party: b.party, late30: 0, slipping: 0, score: 0, oldest: null };
    if (b.late > 30) { g.late30 += b.amount; g.score += b.amount * Math.min(b.late, 180) / 30; } else g.slipping += b.amount;
    if (!g.oldest || b.late > g.oldest.late) g.oldest = b;
    m.set(k, g);
  }
  return [...m.values()].filter((g) => g.late30 > 0)
    .map((g) => Object.assign(g, { paidRecently: recentPay.get(norm(g.party)) || null }))
    .sort((x, y) => y.score - x.score);
}

function insights(ctx) {
  const an = ctx.analytics, M = ctx.material, out = [];
  const push = (x) => out.push(Object.assign({ severity: 'medium', impact: 0 }, x));
  const wc = an.working_capital || {};
  const recvBills = billRows(ctx, 'receivable');
  const recvParties = byParty(recvBills);
  const recvTotal = recvBills.reduce((s, b) => s + b.amount, 0);
  const recvOver = recvBills.filter((b) => b.late > 0).reduce((s, b) => s + b.amount, 0);
  const daily = dailyBilled90(ctx);

  // Sync freshness first: everything else depends on it.
  if (ctx.lastSync) {
    const hrs = (ctx.now - new Date(ctx.lastSync)) / 3600000;
    // Tally syncs from a PC that has to be on; Zoho Books and Odoo are read from the cloud every night, so a gap
    // there means the connection, not a PC (a Zoho owner was told to switch on the Tally PC, 30 Oct 2026).
    const pc = !ctx.source || ctx.source === 'tally';
    if (hrs > 26) push({ key: 'stale:' + String(ctx.lastSync).slice(0, 10), kind: 'stale', severity: 'high', title: `${SRC(ctx)} hasn't synced since ${dayStr(new Date(new Date(ctx.lastSync).getTime() + 5.5 * 3600000), true)}.`,
      detail: pc ? 'Is the Tally PC switched on with Tally and the Margyn agent running? Until it syncs, new sales, receipts and payments are missing here.'
        : `Margyn reads ${SRC(ctx)} every night, and last night's read didn't come through. Until it does, new sales, receipts and payments are missing here.`,
      action: pc ? 'Switch on the Tally PC and open Tally.' : `Open Organisations and sources and press Sync now on ${SRC(ctx)}; reconnect it if it asks.`,
      ask: `When did ${SRC(ctx)} last sync?` });
  }

  // Overdue money, split the way an accountant would: "slipping" (1-30 days past due, usually a reminder) is not
  // the same as "late" (over a month). Lumping them made ₹3.73 Cr look urgent when ₹1.92 Cr was days old.
  const recentPay = recentReceipts(ctx, 7);
  const late30 = recvBills.filter((b) => b.late > 30).reduce((s, b) => s + b.amount, 0);
  const slipping = recvBills.filter((b) => b.late > 0 && b.late <= 30).reduce((s, b) => s + b.amount, 0);
  const lateParties = lateRanking(recvBills, recentPay);
  // Zoho Books / Odoo call what customers owe invoices, and a customer's line gives what they owe in all before the
  // part that's a month late ("They owe ₹13 L" was the late part of ₹15.4 L, 31 Oct 2026). Tally wording unchanged.
  const cloud = !isTallyBook(ctx), doc = cloud ? 'invoice' : 'bill';
  const owedAll = new Map(recvParties.map((g) => [norm(g.party), g.total]));
  if (late30 >= M) {
    // Who to call first: late but not hopeless. A bill over a year old is old debt (its own point), not a phone call.
    const first = lateParties.find((g) => !g.paidRecently && g.oldest.late <= 365) || lateParties.find((g) => g.oldest.late <= 365);
    // Tagged with the customer it says to call, so Watch's one-point-per-customer rule doesn't add their own line too.
    push({ key: 'overdue_total', kind: 'overdue_total', party: first ? first.party : undefined, severity: pctOf(late30, recvTotal) > 25 ? 'high' : 'medium', impact: late30,
      title: `${inr(late30)} of the ${inr(recvTotal)} customers owe you is more than a month late.`,
      detail: (slipping >= M ? `Another ${inr(slipping)} went past due in the last 30 days; a reminder usually does it. ` : '') +
        (lateParties.length ? 'Most late: ' + lateParties.slice(0, 3).map((g) => `${niceName(g.party)} ${inr(g.late30)}`).join(', ') + '.' : '') +
        (daily > 0 ? ` Every 10 days faster collection frees about ${inr(daily * 10)}.` : ''),
      action: first ? `Start with ${niceName(first.party)}: ${inr(first.late30)}${cloud ? ' more than a month late' : ''}, oldest ${doc} ${first.oldest.late} days late.` : null,
      ask: 'Who owes me the most, and how late are they?' });
  } else if (slipping >= 2 * M) {
    push({ key: 'slipping_total', kind: 'slipping', severity: 'low', impact: slipping,
      title: `${inr(slipping)} went past due in the last 30 days.`, detail: 'Nothing is badly late yet. A reminder now keeps it that way.',
      action: null, ask: 'Who owes me the most, and how late are they?' });
  }
  const veryOld = recvParties.filter((g) => g.age > 365);
  const veryOldAmt = recvBills.filter((b) => owedFor(b) > 365).reduce((s, b) => s + b.amount, 0);
  if (veryOldAmt >= M / 2) push({ key: 'old_debts', kind: 'old_debts', severity: 'low', impact: veryOldAmt,
    title: `${inr(veryOldAmt)} has been unpaid for over a year.`,
    detail: veryOld.slice(0, 4).map((g) => `${niceName(g.party)} (${g.age} days)`).join(', ') + `. ${cloud ? 'Invoices' : 'Bills'} this old are usually disputed, short-paid, or paid but never knocked off in ` + SRC(ctx) + '.',
    action: 'Decide for each with your CA: chase, settle the difference, or write it off.', ask: `Which ${doc}s are more than a year old?` });

  // Customers more than a month late, ranked by money x how late (₹2.67 L at 212 days outranks ₹53 L at 11 days).
  // A customer who paid in the last week is not "chase them": what's left is usually a short payment.
  for (const g of lateParties.filter((x) => x.late30 >= M / 2 && x.oldest.late <= 365).slice(0, 3)) {
    const o = g.oldest, name = niceName(g.party);
    const billTxt = `${doc} ${o.ref ? o.ref + ' ' : ''}(${inr(o.amount)}${o.date ? ', ' + dayStr(o.date) : ''})`;
    if (g.paidRecently) {
      push({ key: 'short:' + norm(g.party) + ':' + norm(o.ref), kind: 'short_paid', party: g.party, severity: 'low', impact: g.late30,
        title: `${name} paid ${inr(g.paidRecently.amount)} on ${dayStr(g.paidRecently.dt)}, but ${billTxt} is still open, ${o.late} days late.`,
        detail: 'Usually a short payment, a deduction, or a receipt not set against the right bill in ' + SRC(ctx) + '.',
        action: `Ask your accountant to check ${o.ref ? doc + ' ' + o.ref : 'that ' + doc} against their payment.`, ask: `Tell me about ${g.party}` });
    } else {
      push({ key: 'late:' + norm(g.party), kind: 'late', party: g.party, severity: g.late30 >= 10 * M || o.late > 90 ? 'high' : 'medium', impact: g.late30, score: g.score,
        title: cloud && owedAll.get(norm(g.party)) > g.late30 + 0.5
          ? `${name} owes ${inr(owedAll.get(norm(g.party)))} in all; ${inr(g.late30)} of it is more than a month late. Oldest is ${billTxt}, ${o.late} days.`
          : `${name} owes ${inr(g.late30)} that's more than a month late; oldest is ${billTxt}, ${o.late} days.`,
        detail: (g.slipping > 0 ? `Plus ${inr(g.slipping)} that went past due recently. ` : '') + (() => { const h = require('./usualPay').forParty(ctx, g.party); if (h) return `They usually take about ${h.days} days to pay.`; const c = (an.customers || []).find((x) => norm(x.party) === norm(g.party)); return c && c.dso_days != null ? (isTallyBook(ctx) ? `They usually take about ${Math.round(c.dso_days)} days to pay.` : `What they owe is about ${Math.round(c.dso_days)} days of what they buy from you.`) : ''; })(),   // DSO, not how fast they pay a bill (the Cash forecast's "usually pays in")
        action: `Call ${name} about ${o.ref ? doc + ' ' + o.ref : 'the oldest ' + doc}.`, ask: `Tell me about ${g.party}` });
    }
  }

  // Regular customers who've gone quiet.
  const fy = resolvePeriod('this_fy', ctx.now);
  for (const g of byNet(ctx.rows.filter((r) => inPeriod(r, fy))).slice(0, 60)) {
    if (g.months.size < 3 || g.net < M || !g.last) continue;
    const days = [...g.days].sort();
    const gaps = days.slice(1).map((d, i) => (Date.parse(d) - Date.parse(days[i])) / DAY).sort((x, y) => x - y);
    const med = gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
    const since = Math.round((ctx.today - g.last) / DAY);
    if (med == null || since < Math.max(45, 3 * med)) continue;
    push({ key: 'quiet:' + norm(g.party), kind: 'quiet', party: g.party, severity: g.net >= 10 * M ? 'high' : 'medium', impact: g.net,
      title: `${niceName(g.party)} hasn't ordered for ${since} days.`,
      detail: `They bought ${inr(g.net)} this year and usually order every ${Math.max(1, Math.round(med))} days. Last order ${dayStr(g.last)}.`,
      action: `Check in with ${niceName(g.party)}: lost order, price, or a problem?`, ask: `Tell me about ${g.party}` });
  }

  // Concentration.
  const ranked = byNet(ctx.rows.filter((r) => inPeriod(r, fy)));
  const totNet = ranked.reduce((s, g) => s + g.net, 0);
  if (ranked.length && totNet > 0 && !isCounter(ctx, ranked[0].party)) {
    const s1 = pctOf(ranked[0].net, totNet), s5 = pctOf(ranked.slice(0, 5).reduce((s, g) => s + g.net, 0), totNet);
    if (s1 >= 15 || s5 >= 50) {
      const owes = recvParties.find((g) => norm(g.party) === norm(ranked[0].party));
      push({ key: 'concentration', kind: 'concentration', party: ranked[0].party, severity: s1 >= 25 ? 'high' : 'low', impact: ranked[0].net,
        title: `${niceName(ranked[0].party)} is ${pctStr(s1)} of your sales this year${owes ? ' and owes you ' + inr(owes.total) : ''}.`,
        detail: `Your top 5 customers are ${pctStr(s5)} of sales. Losing or delaying one big buyer moves the whole business.`,
        action: null, ask: 'Who are my biggest customers?' });
    }
  }

  // How long customers take to pay. (This used to compare against "you pay suppliers in 5 days", worked out
  // from supplier bills Tally doesn't track bill by bill; that half was wrong, so it's gone.)
  if (wc.dso_days != null && wc.dso_days >= 45 && daily > 0) {
    const cd = cashAndDebt(ctx);
    push({ key: 'collection_days', kind: 'collection_days', severity: 'low', impact: daily * 10,
      title: `Customers take about ${Math.round(wc.dso_days)} days to pay you.`,
      detail: `Every 10 days faster frees about ${inr(daily * 10)}${cd.interest_paid_this_fy !== '₹0' ? `; you've paid ${cd.interest_paid_this_fy} interest this year` : ''}.`,
      action: 'Agree shorter credit with new orders, or a small discount for paying early.', ask: 'How much interest am I paying, and why?' });
  }

  // Commission and other big cost lines as a share of sales.
  const commission = new Map();
  let netFy = 0;
  for (const r of ctx.rows) {
    if (!inPeriod(r, fy)) continue;
    netFy += r.sales - r.returns;
    for (const l of r.lines) if (/commission|brokerage/i.test(l.ledger) && (l.bucket === 'opex' || l.bucket === 'direct_expense')) commission.set(r.mk, (commission.get(r.mk) || 0) - l.amount);
  }
  const commTot = [...commission.values()].reduce((a, b) => a + b, 0);
  if (netFy > 0 && pctOf(commTot, netFy) >= 2) push({ key: 'commission', kind: 'commission', severity: 'low', impact: commTot,
    title: `Commission is ${inr(commTot)} this year, ${pctStr(pctOf(commTot, netFy))} of sales.`,
    detail: 'It\'s one of your biggest costs after purchases. Each 1% of sales saved here is about ' + inr(netFy / 100) + ' a year so far.',
    action: null, ask: 'Show commission by month' });

  // Expense jumps in the last complete month.
  const pnl = (an.pnl || []).filter((m) => !m.provisional && !m.partial_start && !m.costs_incomplete);
  if (pnl.length >= 3) {
    const lastM = pnl[pnl.length - 1].month, prior = pnl.slice(-4, -1).map((m) => m.month);
    const per = new Map();
    for (const r of ctx.rows) {
      if (r.mk !== lastM && !prior.includes(r.mk)) continue;
      for (const l of r.lines) if (l.bucket === 'opex' || l.bucket === 'direct_expense') {
        const e = per.get(l.ledger) || {}; e[r.mk] = (e[r.mk] || 0) - l.amount; per.set(l.ledger, e);
      }
    }
    const jumps = [];
    for (const [ledger, e] of per) {
      const cur = e[lastM] || 0, avg = prior.reduce((s, m) => s + (e[m] || 0), 0) / prior.length;
      if (cur - avg >= M / 2 && (avg <= 0 || cur / avg >= 1.5)) jumps.push({ ledger, cur, avg });
    }
    jumps.sort((x, y) => (y.cur - y.avg) - (x.cur - x.avg));
    for (const j of jumps.slice(0, 2)) push({ key: 'expense:' + norm(j.ledger) + ':' + lastM, kind: 'expense_jump', severity: 'medium', impact: j.cur - j.avg,
      title: Math.abs(j.avg) < 1
        ? `${j.ledger} was ${inr(j.cur)} in ${monthLabel(lastM)}, new this month: nothing was booked there in the ${prior.length} months before.`
        : `${j.ledger} was ${inr(j.cur)} in ${monthLabel(lastM)}, against about ${inr(j.avg)} a month before.`,
      detail: 'A one-off, or something to look at?', action: null, ask: `Show ${j.ledger} entries in ${monthLabel(lastM)}` });
  }

  // Unfinished month.
  const unb = (an.pnl || []).filter((m) => m.costs_incomplete).slice(-1)[0];
  if (unb) push({ key: 'unbooked:' + unb.month, kind: 'unbooked', severity: 'medium', impact: num(unb.typical_opex) - num(unb.opex),
    title: `${monthLabel(unb.month)}'s running costs aren't fully in ${SRC(ctx)} yet.`,
    detail: `Booked so far ${inr(unb.opex)} against a usual ${inr(unb.typical_opex)}. Salaries and bills are probably still to be entered, so that month's profit looks better than it is.`,
    action: 'Ask your accountant to finish booking the month.', ask: `What did ${monthLabel(unb.month)} look like?` });

  // Sales against the usual month.
  const closedSales = (an.pnl || []).filter((m) => !m.provisional && !m.partial_start && m.net_sales > 0);
  if (closedSales.length >= 3) {
    const last = closedSales[closedSales.length - 1], before = closedSales.slice(0, -1);
    const avg = before.reduce((s, m) => s + m.net_sales, 0) / before.length;
    const ch = pctOf(last.net_sales - avg, avg);
    if (Math.abs(ch) >= 15) push({ key: 'sales_trend:' + last.month, kind: 'sales_trend', severity: ch < 0 ? 'medium' : 'low', impact: Math.abs(last.net_sales - avg),
      title: `${monthLabel(last.month)} sales were ${inr(last.net_sales)}, ${Math.abs(ch)}% ${ch < 0 ? 'below' : 'above'} your monthly average of ${inr(avg)}.`,
      detail: ch < 0 ? 'Which customers bought less is the first thing to check.' : 'Good month. Worth knowing which customers drove it.',
      action: null, ask: `Which customers bought ${ch < 0 ? 'less' : 'more'} in ${monthLabel(last.month)}?` });
  }

  // Products: below cost, likely unit mix-ups, free goods.
  const stats = productStats(ctx, fy);
  const below = stats.filter((s) => s.margin != null && s.margin < 0 && s.price != null && s.price >= 0.25 * s.cost);
  const belowLoss = below.reduce((t, s) => t - s.margin, 0);
  if (below.length && belowLoss >= M / 4) push({ key: 'below_cost', kind: 'below_cost', severity: belowLoss >= M ? 'medium' : 'low', impact: belowLoss,
    title: `${below.length} item${below.length === 1 ? '' : 's'} sold below cost this year, losing about ${inr(belowLoss)}.`,
    detail: below.sort((x, y) => x.margin - y.margin).slice(0, 3).map((s) => `${s.g.item} (sold ${inr(s.price)}, costs ${inr(s.cost)})`).join('; ') + '.',
    action: 'Check the price list for these.', ask: 'Which items am I selling below cost?' });
  const odd = stats.filter((s) => s.cost != null && s.price != null && s.price > 0 && s.price < 0.25 * s.cost && s.g.value >= 5000);
  for (const s of odd.slice(0, 2)) push({ key: 'unit:' + norm(s.g.item), kind: 'unit_mismatch', severity: 'low', impact: s.g.qty * s.cost - s.g.value,
    title: `${s.g.item} sells at ${inr(s.price)} but costs ${inr(s.cost)} a unit.`,
    detail: 'That gap is too big to be a discount. Usually the item is bought by the pack and sold by the piece (or the other way round) under one unit in ' + SRC(ctx) + '. If it\'s real, it\'s a loss.',
    action: 'Check the unit on this item in ' + SRC(ctx) + '.', ask: `Tell me about ${s.g.item}` });

  // GST due.
  const gd = gstDue(ctx);
  if (gd && gd.left_to_pay >= M / 2) {
    if (gd.days_left >= 0 && gd.days_left <= 20) push({ key: 'gst:' + gd.month, kind: 'gst_due', severity: gd.days_left <= 7 ? 'high' : 'medium', impact: gd.left_to_pay,
      title: `GST for ${monthLabel(gd.month)} looks like about ${inr(gd.left_to_pay)}${gd.paid ? ' still to pay' : ''}, usually due ${dayStr(gd.due)}.`,
      detail: (gd.paid ? `${inr(gd.paid)} of about ${inr(gd.estimate)} has been paid this month. ` : '') + 'Estimate from your ' + SRC(ctx) + ' tax ledgers (output less input). Your CA\'s return is the real figure.',
      action: 'Keep the cash ready.', ask: 'How much GST do I owe?' });
  }

  // Money that just came in, and bills that just went overdue (Watch news).
  const recent = addDays(ctx.today, -3);
  for (const r of ctx.rows) {
    if (r.kind !== 'receipt' || r.dt < recent || r.total < 2 * M) continue;
    push({ key: 'receipt:' + (r.guid || r.day + ':' + norm(r.party) + ':' + Math.round(r.total)), kind: 'receipt', party: r.party, severity: 'low', impact: r.total,
      title: `${inr(r.total)} came in from ${r.party ? niceName(r.party) : 'a customer'} on ${dayStr(r.dt)}.`, detail: null, action: null, ask: r.party ? `What does ${r.party} still owe?` : null, news: true });
  }
  // Bills that went past due this week: one line per customer, not one per bill (three Alkem bills were three points).
  const fresh = new Map();
  for (const b of recvBills) {
    if (b.late < 1 || b.late > 7) continue;
    const k = norm(b.party), g = fresh.get(k) || { party: b.party, amount: 0, refs: [] };
    g.amount += b.amount; g.refs.push(b.ref); fresh.set(k, g);
  }
  for (const g of fresh.values()) {
    if (g.amount < 2 * M || recentPay.has(norm(g.party))) continue;
    const n = g.refs.length;
    push({ key: 'newdue:' + norm(g.party) + ':' + g.refs.map(norm).sort().join(','), kind: 'newly_overdue', party: g.party, severity: 'low', impact: g.amount,
      title: `${niceName(g.party)}: ${n === 1 ? 'a ' + inr(g.amount) + ' ' + doc : n + ' ' + doc + 's, ' + inr(g.amount) + ','} went past due this week.`,
      detail: null, action: 'A polite reminder now is easier than a chase later.', ask: `Tell me about ${g.party}`, news: true });
  }

  // Possible duplicates in the last 60 days.
  const seen = new Map(), twice = new Set();   // three alike are one finding, not two with the same key (23 Dec 2026)
  for (const r of ctx.rows) {
    if (r.dt < addDays(ctx.today, -60) || !['sales', 'purchase', 'payment'].includes(r.kind) || !r.party || r.total < M / 2) continue;
    const k = r.kind + '|' + norm(r.party) + '|' + r.day + '|' + Math.round(r.total);
    const prev = seen.get(k);
    if (prev && twice.has(k)) continue;
    if (prev && prev.number !== r.number) twice.add(k), push({ key: 'dup:' + k, kind: 'duplicate', severity: 'low', impact: r.total,
      title: `Two ${r.kind === 'sales' ? 'invoices' : r.kind === 'purchase' ? 'purchase bills' : 'payments'} of ${inr(r.total)} to ${niceName(r.party)} on ${dayStr(r.dt)}${prev.number || r.number ? ' (' + [prev.number, r.number].filter(Boolean).join(' and ') + ')' : ''}.`,
      detail: 'Could be two genuine orders. Worth a ten-second check that it wasn\'t entered twice.', action: null, ask: `Show entries for ${r.party} on ${dayStr(r.dt)}` });
    else seen.set(k, r);
  }

  out.sort((x, y) => (SEV[y.severity] - SEV[x.severity]) || (y.impact - x.impact));
  return out.map((x) => Object.assign(x, { impact_text: x.impact ? inr(x.impact) : null }));
}

function attention(ctx, args) {
  const list = insights(ctx);
  const top = Math.max(1, Math.min(12, parseInt(args && args.top, 10) || 6));
  return {
    source: sourceLine(ctx),
    things_to_know: list.slice(0, top).map((x) => ({ what: x.title, why: x.detail || undefined, next: x.action || undefined, how_big: x.impact_text || undefined, priority: x.severity })),
    more: list.length > top ? list.length - top : 0,
    note: 'Worked out from the books in plain JS, biggest and most urgent first.'
  };
}

/* ---------------- the opening read ----------------
   What the Margyn panel says when someone signs in: cash, who owes most, what's late, bills due this week, and with
   `since` (the last visit, ISO) what moved in the books since then: money in and from whom, what went overdue, new
   invoices. Every figure is from the books; nothing is estimated. `numbers` carries the same figures unformatted. */
function openingRead(ctx, args) {
  const a = args || {};
  const t = ctx.today.getTime(), todayKey = isoDay(ctx.today);
  const recv = billRows(ctx, 'receivable'), pay = tradeOnly(billRows(ctx, 'payable'));
  const parties = byParty(recv);
  const recvTotal = recv.reduce((x, b) => x + b.amount, 0), recvOver = recv.filter((b) => b.late > 0).reduce((x, b) => x + b.amount, 0);
  const due7 = pay.filter((b) => b.due && b.due.getTime() >= t && b.due.getTime() <= t + 7 * DAY && !(b.late > 0)).sort((x, y) => x.due - y.due);
  const due7Total = due7.reduce((x, b) => x + b.amount, 0), payOver = pay.filter((b) => b.late > 0).reduce((x, b) => x + b.amount, 0);
  let cash = null;
  try { cash = cashAndDebt(ctx).raw.cash; } catch (e) { /* no cash ledgers read */ }
  const who = SRC(ctx) === 'Tally' || isTallyBook(ctx) ? 'bills' : 'invoices';
  const out = {
    source: sourceLine(ctx),
    as_of: dayStr(ctx.today, true),
    entries: ctx.rows.length,
    cash: cash == null ? undefined : inr(cash),
    customers_owe: { total: inr(recvTotal), overdue: inr(recvOver), customers: parties.length, [who]: recv.length },
    who_owes_most: parties.slice(0, 5).map((g) => ({ customer: g.party, owed: inr(g.total), overdue: inr(g.overdue), oldest_days_late: g.oldest })),
    most_overdue: parties.filter((g) => g.overdue > 0).sort((x, y) => y.overdue - x.overdue).slice(0, 3).map((g) => ({ customer: g.party, overdue: inr(g.overdue), oldest_days_late: g.oldest })),
    bills_due_next_7_days: { total: inr(due7Total), count: due7.length, list: due7.slice(0, 10).map((b) => ({ vendor: b.party, number: b.ref || undefined, due: dayStr(b.due, true), amount: inr(b.amount) })) },
    bills_overdue: inr(payOver)
  };
  const numbers = { cash, recv_total: recvTotal, recv_overdue: recvOver, due7: due7Total, pay_overdue: payOver,
    top: parties.slice(0, 5).map((g) => ({ party: g.party, owed: g.total, overdue: g.overdue, late: g.oldest })),
    late: parties.filter((g) => g.overdue > 0).sort((x, y) => y.overdue - x.overdue).slice(0, 3).map((g) => ({ party: g.party, overdue: g.overdue, late: g.oldest })),
    due7_list: due7.slice(0, 10).map((b) => ({ party: b.party, ref: b.ref || null, due: isoDay(b.due), amount: b.amount })) };
  const sinceMs = a.since ? Date.parse(a.since) : NaN;
  if (Number.isFinite(sinceMs)) {
    // Entries carry a day, not a time: everything dated on or after the India day of the last visit.
    const from = new Date(sinceMs + 330 * 60000).toISOString().slice(0, 10);
    const fresh = ctx.rows.filter((r) => r.day >= from && r.day <= todayKey);
    const paidBy = new Map();
    for (const r of fresh) {
      if (r.kind !== 'receipt' || !r.party || !(r.total > 0)) continue;
      const k = norm(r.party), g = paidBy.get(k) || { party: r.party, amount: 0, last: r.dt };
      g.amount += r.total; if (r.dt > g.last) g.last = r.dt;
      paidBy.set(k, g);
    }
    const paid = [...paidBy.values()].sort((x, y) => y.amount - x.amount);
    const lateNow = new Map();
    for (const b of recv) {
      if (!(b.late > 0) || !b.due || isoDay(b.due) < from) continue;
      const k = norm(b.party), g = lateNow.get(k) || { party: b.party, amount: 0 };
      g.amount += b.amount; lateNow.set(k, g);
    }
    const late = [...lateNow.values()].sort((x, y) => y.amount - x.amount);
    const sales = fresh.filter((r) => r.kind === 'sales' && r.sales > 0);
    const sum = (xs, f) => xs.reduce((x, y) => x + f(y), 0);
    out.since = {
      from: dayStr(A.parseDate(from), true),
      money_in: { total: inr(sum(paid, (g) => g.amount)), from_customers: paid.length, by_customer: paid.slice(0, 5).map((g) => ({ customer: g.party, amount: inr(g.amount), last_on: dayStr(g.last, true) })) },
      went_overdue: { total: inr(sum(late, (g) => g.amount)), customers: late.length, by_customer: late.slice(0, 5).map((g) => ({ customer: g.party, amount: inr(g.amount) })) },
      new_sales_entries: { count: sales.length, total: inr(sum(sales, (r) => r.sales - r.returns)) }
    };
    numbers.since = { from, money_in: sum(paid, (g) => g.amount), paid: paid.slice(0, 5).map((g) => ({ party: g.party, amount: g.amount, on: isoDay(g.last) })),
      went_overdue: sum(late, (g) => g.amount), late: late.slice(0, 5).map((g) => ({ party: g.party, amount: g.amount })), new_sales: sales.length };
  }
  out.numbers = numbers;
  out.note = 'Straight from the books as of the last sync: who owes what invoice by invoice, money in from receipts dated since the last visit.';
  return out;
}

/* ---------------- extras for the Margin page ---------------- */

function kitsTable(ctx) {
  const fy = resolvePeriod('this_fy', ctx.now);
  const sold = new Map(productStats(ctx, fy).map((s) => [s.g.item, s]));
  return Object.values(ctx.assembled).map((k) => {
    const s = sold.get(k.item);
    const unit = k.qty > 0 ? k.value / k.qty : null;
    return {
      item: k.item, batches: k.batches, made_qty: Math.round(k.qty), cost_per_unit: unit != null ? Math.round(unit * 100) / 100 : null,
      parts: Object.keys(k.components).length,
      sold_qty: s ? Math.round(s.g.qty) : 0, sales: s ? Math.round(s.g.value) : 0,
      avg_price: s && s.price != null ? Math.round(s.price * 100) / 100 : null,
      margin_pct: s && s.marginPct != null ? s.marginPct : null
    };
  }).filter((k) => k.made_qty > 0).sort((x, y) => y.sales - x.sales).slice(0, 25);
}

function branchTable(ctx) {
  const fy = resolvePeriod('this_fy', ctx.now);
  const m = new Map();
  for (const r of ctx.rows) {
    // Credit notes usually carry no branch in their type name, so the split is on sales invoices.
    if (!inPeriod(r, fy) || r.kind !== 'sales') continue;
    const b = r.branch || 'Main';
    const g = m.get(b) || { branch: b, net_sales: 0, invoices: 0, customers: new Set(), months: {} };
    g.net_sales += r.sales - r.returns; if (r.kind === 'sales') g.invoices++;
    if (r.party) g.customers.add(norm(r.party));
    g.months[r.mk] = (g.months[r.mk] || 0) + r.sales - r.returns;
    m.set(b, g);
  }
  const tot = [...m.values()].reduce((s, g) => s + g.net_sales, 0);
  if (m.size < 2) return [];
  return [...m.values()].sort((x, y) => y.net_sales - x.net_sales).map((g) => ({
    branch: g.branch, net_sales: Math.round(g.net_sales), share_pct: pctOf(g.net_sales, tot), invoices: g.invoices, customers: g.customers.size,
    months: Object.entries(g.months).sort().map(([k, v]) => ({ month: k, net_sales: Math.round(v) }))
  }));
}

function concentration(ctx) {
  const fy = resolvePeriod('this_fy', ctx.now);
  const ranked = byNet(ctx.rows.filter((r) => inPeriod(r, fy))).filter((g) => !isCounter(ctx, g.party));
  if (!ranked.length) return null;
  const tot = byNet(ctx.rows.filter((r) => inPeriod(r, fy))).reduce((s, g) => s + g.net, 0);
  if (!tot) return null;
  const share = (n) => pctOf(ranked.slice(0, n).reduce((s, g) => s + g.net, 0), tot);
  return { customers: ranked.length, top1: { party: ranked[0].party, share_pct: share(1) }, top5_pct: share(5), top10_pct: share(10) };
}

function quietCustomers(ctx) {
  return insights(ctx).filter((x) => x.kind === 'quiet').map((x) => ({ title: x.title, detail: x.detail }));
}

/** Everything the analytics endpoint adds to the Margin page. Never throws on missing pieces. */
function buildInsights(book, analytics, opts) {
  const ctx = prepare(book, Object.assign({}, opts || {}, { analytics }));
  const cd = cashAndDebt(ctx);
  return {
    // For the cash forecast's wording: a business on an overdraft has more headroom than its bank balance.
    funding: { overdraft: cd.notes.some((n) => /overdraft/.test(n)), total_borrowed: cd.total_borrowed, interest_this_fy: cd.interest_paid_this_fy },
    insights: insights(ctx).slice(0, 20),
    kits: kitsTable(ctx),
    kits_note: book.no_production_entries ? `${book.source_name || SRC(ctx)} has no production entries, so there are no kits you assemble to cost from their parts.` : undefined,
    branches: branchTable(ctx),
    concentration: concentration(ctx),
    receivables_ageing: ageing(billRows(ctx, 'receivable'))
  };
}

module.exports = {
  noCreditPeriod, monthlyReceipts,
  inr, pctStr, dayStr, resolvePeriod, PERIODS, MEASURES, GROUPS,
  prepare, summary, breakdown, findEntries, moneyOwed, partyProfile, products, cashAndDebt, ledgerTie, isBorrowing, insights, attention, openingRead,
  buildInsights, kitsTable, branchTable, concentration, quietCustomers, matcher, branchOf, kindOf, niceName,
  billRows, dailySales90, lateRanking, recentReceipts, gstDue
};
