/**
 * Tally analytics — P&L, margin, customer economics, working capital, GST
 * estimate and data-quality checks, computed ONLY from what the Tally agent
 * already syncs (ledgers + vouchers + bills). No agent change needed.
 *
 * Pure: takes rows, returns one object. api/tally.js?action=analytics loads the
 * rows and calls computeAnalytics(); the app page, Margyn's context block and
 * the voice tools all read that one payload so they can never disagree.
 *
 * Everything here is provenance 'signal' (one ERP, no bank / GST corroboration
 * yet). Figures are labelled with how they were derived and how confident we
 * are; we never recompute Tally's own stock valuation.
 *
 * Sign conventions (see tallyClient.parseVouchers): voucher ledger entries are
 * negative = debit, positive = credit. Ledger closing balances arrive with an
 * uncertain sign, so balance-sheet figures use magnitudes.
 *
 * Stock lines (voucher.items) only exist once the agent is updated; every item
 * level output degrades to `items_available: false` until then.
 *
 * Lessons from building the connector (TALLY-CONNECTOR-HANDOFF.md) that shape
 * this file:
 *  - Real Tally returns an EMPTY closing balance for most balance-sheet ledgers
 *    (only P&L ledgers resolved), so stock and cash are never assumed present;
 *    cash is derived from vouchers when Tally gave no balance, stock is marked
 *    unavailable, and both are said out loud.
 *  - The Day Book also lists non-accounting vouchers (orders, delivery notes,
 *    memoranda, stock journals). Counting them would double-count sales.
 *  - The sign convention of ledger balances vs voucher amounts was never
 *    confirmed on a real credit balance. We infer it from the data and report
 *    how sure we are instead of assuming.
 *  - Names arrive with stray control characters and leading spaces; ledger
 *    matching ignores case, spacing and control characters.
 *  - Vouchers are never swept when deleted or edited in Tally (ledgers and bills
 *    are snapshots), so ledger tie-out is the drift detector.
 *  - Two active installs on one company would double every voucher: rows are
 *    de-duplicated on Tally's own GUID.
 *  - Phases 2 and 3 soft-fail in the agent, so the last sync outcome per kind is
 *    part of the confidence story.
 */

const { calibrateBills, todayIstMs } = require('./tallyBills');

/* ---------------- classification ---------------- */

// Ledger names arrive with control characters / stray spaces and Tally treats
// names case-insensitively, so compare on this key.
const nameKey = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// Tally's standard primary groups and their common spellings.
const PARENT_RULES = [
  [/^salesaccounts?$/, 'sales'],
  [/^purchaseaccounts?$/, 'purchases'],
  [/^(directexpenses?|expensesdirect|directexpensescr)$/, 'direct_expense'],
  [/^(indirectexpenses?|expensesindirect|indirectexpensescr)$/, 'opex'],
  [/^(directincomes?|incomedirect|directincomesdr)$/, 'direct_income'],
  [/^(indirectincomes?|incomeindirect)$/, 'other_income'],
  [/^dutiesandtaxes$|^dutiestaxes$|^dutiestax$/, 'tax'],
  [/^sundrydebtors?$/, 'debtor'],
  [/^sundrycreditors?$/, 'creditor'],
  [/^bank(occ|od)/, 'bank_od'],
  [/^bankaccounts?$|^bank$/, 'bank'],
  [/^cashinhand$/, 'cash'],
  [/^stockinhand$/, 'stock'],
  [/^(fixedassets?|investments?|loansliability|loansandadvancesasset|loansadvancesasset|currentassets?|currentliabilities|currentliability|capitalaccount|reservessurplus|reservesandsurplus|suspenseac|suspenseaccount|securedloans?|unsecuredloans?|depositsasset|provisions?|miscexpensesasset|branchdivisions|retainedearnings|primary)$/, 'balance_sheet']
];

const PL_BUCKETS = ['sales', 'purchases', 'direct_expense', 'direct_income', 'opex', 'other_income'];

function bucketFromParent(parent) {
  const n = norm(parent);
  if (!n) return null;
  for (const [re, b] of PARENT_RULES) if (re.test(n)) return b;
  return null;
}

// Fallback for custom sub-groups / odd names. Always flagged "guessed".
function guessBucket(name, parent) {
  const p = String(parent || '').toLowerCase();
  const n = String(name || '').toLowerCase();
  // People we owe or are owed by come first: "Sundry Creditors for Expenses" is a creditor group,
  // not an expense, and counting payments to them as running cost inflates opex.
  if (/creditor|\bpayables?\b/.test(p)) return 'creditor';
  if (/debtor|receivable/.test(p)) return 'debtor';
  if (/remuneration|salary|salaries|wages/.test(p)) return 'opex';
  if (/indirect\s*exp/.test(p)) return 'opex';
  if (/indirect\s*inc/.test(p)) return 'other_income';
  // (?<!in): "Indirect Expenses - Admin" contains "direct exp" but is a running cost, not a direct one.
  if (/(?<!in)direct\s*exp|expenses?\s*\(?direct/.test(p)) return 'direct_expense';
  if (/(?<!in)direct\s*inc|income\s*\(?direct/.test(p)) return 'direct_income';
  if (/expense|overhead|admin|\bcosts?\b/.test(p)) return 'opex';
  if (/income|revenue/.test(p)) return 'other_income';
  if (/sales/.test(p)) return 'sales';
  if (/purchase/.test(p)) return 'purchases';
  if (/debtor/.test(p)) return 'debtor';
  if (/creditor/.test(p)) return 'creditor';
  if (/bank/.test(p)) return 'bank';
  if (/tax|duties|gst/.test(p)) return 'tax';
  if (/\b(cgst|sgst|igst|utgst|gst|tds|tcs)\b/.test(n)) return 'tax';
  if (/\bsales?\b|\brevenue\b/.test(n)) return 'sales';
  if (/\bpurchases?\b/.test(n)) return 'purchases';
  if (/freight|carriage|cartage|packing|wages|manufactur|job\s*work|loading|unloading/.test(n)) return 'direct_expense';
  if (/salary|salaries|rent|electricity|travel|telephone|interest|depreciation|insurance|printing|stationery|repair|audit|legal|professional|commission|advertis|marketing|bank\s*charges|office|conveyance|overhead|admin|expense/.test(n)) return 'opex';
  return null;
}

/**
 * ledgers: [{name,parent}], overrides: { ledgerName: bucket }.
 * Returns Map name -> { bucket, confidence: 'confirmed'|'group'|'guessed'|'unknown' }.
 */
/** Placed by Tally's own group or by the owner, not worked out from the name. */
const placedForSure = (confidence) => confidence === 'group' || confidence === 'confirmed';
function classifyLedgers(ledgers, overrides, partyRoles) {
  const out = new Map();
  const ov = {};
  for (const k of Object.keys(overrides || {})) ov[nameKey(k)] = overrides[k];
  for (const l of ledgers || []) {
    if (!l || !l.name) continue;
    const key = nameKey(l.name);
    let c;
    if (ov[key]) c = { bucket: ov[key], confidence: 'confirmed' };
    else {
      // Tally's own answer first: the immediate group, then the primary group it rolls up to.
      const direct = bucketFromParent(l.parent) || bucketFromParent(l.primary_group);
      if (direct) c = { bucket: direct, confidence: 'group' };
      else {
        // Tally gives only the immediate parent, so a customer under a custom group ("PHARMA GIFTING")
        // looks unplaced. How the ledger is USED settles it: a party on a sale is a customer, on a purchase a vendor.
        const role = partyRoles && partyRoles.get(key);
        if (role) c = { bucket: role, confidence: 'inferred' };
        else {
          const g = guessBucket(l.name, l.parent);
          c = g ? { bucket: g, confidence: 'guessed' } : { bucket: 'unknown', confidence: 'unknown' };
        }
      }
    }
    out.set(key, c);
    out.set(l.name, c);
  }
  return out;
}

/**
 * Each year's entries are classified by that year's own Tally file. A ledger can sit under another group in
 * next year's file (Care Hygiene: about 5.3 L moved between running costs and cost of goods), and using this
 * year's grouping for last year's entries shifted last year's gross margin from 21.8% to 21.6%.
 * Returns (name, company) -> { bucket, confidence } or null when that file has no such ledger.
 */
function priorClassifier(priorLedgers, overrides, partyRoles) {
  const by = new Map();
  for (const l of priorLedgers || []) { if (!l || !l.name || !l.company_name) continue; if (!by.has(l.company_name)) by.set(l.company_name, []); by.get(l.company_name).push(l); }
  const maps = new Map();
  for (const [c, rows] of by) maps.set(c, classifyLedgers(rows, overrides || {}, partyRoles));
  return (name, company) => { const m = company ? maps.get(company) : null; return m ? (m.get(name) || m.get(nameKey(name)) || null) : null; };
}

/* ---------------- small helpers ---------------- */

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round(num(n) * 100) / 100;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (k) => { const [y, m] = String(k).split('-'); return `${MON[(+m || 1) - 1]} ${y}`; };
const p1 = (n) => (Math.round(Number(n) * 10) / 10);
const pct = (a, b) => (b ? r2((a / b) * 100) : null);

function parseDate(d) {
  if (!d) return null;
  const s = String(d);
  const iso = /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s.slice(0, 10);
  const t = Date.parse(iso + 'T00:00:00Z');
  return Number.isNaN(t) ? null : new Date(t);
}
const monthKey = (dt) => dt.toISOString().slice(0, 7);
const DAY = 86400000;

// Day Book also lists vouchers with no accounting effect. Never count these.
const NON_ACCOUNTING = /\b(sales|purchase)\s*orders?\b|delivery\s*note|receipt\s*note|rejections?\s*(in|out)|memorandum|stock\s*journal|physical\s*stock|job\s*work|material\s*(in|out)|reversing\s*journal|manufacturing\s*journal|stock\s*transfer|attendance/i;
// Payroll is NOT here: Tally payroll vouchers post salaries to the books (2026-10-04). Attendance doesn't.
const isNonAccounting = (t) => NON_ACCOUNTING.test(t || '');
const isCreditNote = (t) => /credit\s*note|sales?\s*returns?/i.test(t || '');
const isDebitNote = (t) => /debit\s*note|purchases?\s*returns?/i.test(t || '');
// Voucher types are often renamed ("KANDIVALI SALE", "VASAI SALES"), so match sale or sales.
const isSalesType = (t) => /\bsales?\b/i.test(t || '') && !isCreditNote(t);
const isPurchaseType = (t) => /purchase/i.test(t || '') && !isDebitNote(t);
const normParty = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/* ---------------- de-duplication ---------------- */

// Two active installs on one company (two PCs, a re-pair that wasn't revoked)
// carry the same Tally GUIDs. Keep one row per real record.
function dedupe(rows, keyOf, prefer) {
  const seen = new Map();
  for (const r of rows || []) {
    if (!r) continue;
    const k = keyOf(r);
    if (k == null) { seen.set(Symbol('nokey'), r); continue; }
    const cur = seen.get(k);
    if (!cur || (prefer && prefer(r, cur))) seen.set(k, r);
  }
  return [...seen.values()];
}

/* Which ledgers are customers and which are vendors, judged from how vouchers use them. */
function partyRolesFromVouchers(vouchers) {
  const tally = new Map();
  for (const v of vouchers || []) {
    if (!v || isNonAccounting(v.voucher_type)) continue;
    const t = v.voucher_type || '';
    const role = isSalesType(t) || isCreditNote(t) || /receipt/i.test(t) ? 'debtor'
      : isPurchaseType(t) || isDebitNote(t) || /payment/i.test(t) ? 'creditor' : null;
    if (!role) continue;
    const names = new Set();
    if (v.party_name) names.add(nameKey(v.party_name));
    for (const e of Array.isArray(v.entries) ? v.entries : []) if (e && e.is_party && e.ledger) names.add(nameKey(e.ledger));
    for (const k of names) {
      const r = tally.get(k) || { debtor: 0, creditor: 0 };
      r[role]++; tally.set(k, r);
    }
  }
  const out = new Map();
  for (const [k, r] of tally) if (r.debtor !== r.creditor) out.set(k, r.debtor > r.creditor ? 'debtor' : 'creditor');
  return out;
}

/* Item invoices hold the Sales / Purchase ledger line inside the stock lines, which older agents never sent.
   Every voucher balances to zero, so the missing line is exactly what is needed to balance it. */
const IMPLIED_SALES = '(Sales from item lines)';
const IMPLIED_PURCHASES = '(Purchases from item lines)';
function impliedEntry(v, entries) {
  const t = v.voucher_type || '';
  const sales = isSalesType(t) || isCreditNote(t), purch = isPurchaseType(t) || isDebitNote(t);
  if (!sales && !purch) return null;
  const sum = entries.reduce((a, e) => a + num(e.amount), 0);
  // Only a missing line (most of the invoice), never a rounding or stray few rupees.
  if (Math.abs(sum) <= Math.max(1, 0.05 * Math.abs(num(v.amount)))) return null;
  return { ledger: sales ? IMPLIED_SALES : IMPLIED_PURCHASES, amount: -sum, is_party: false, implied: true };
}

/* ---------------- the engine ---------------- */

/* ---------------- which period do Tally's balances cover? (2026-10-11) ---------------- */

/**
 * The agent asks Tally for ledger balances without dates, so Tally answers for whatever period is set on its
 * screen. Care Hygiene keeps two financial years in one company; with the screen on 2025-26 the "closing"
 * balances stopped at 31 Mar 2026 while the vouchers ran to October, and Margyn showed March's cash, loans and
 * customer balances as today's and failed 10 of 12 ledger tie-outs. Nobody has to tell us the period: every
 * ledger's closing less opening equals its entries over exactly that period, so the window (whole months, from
 * the first synced month or any 1 April) that the most ledgers tie to is the one Tally used.
 * Returns null when there are too few ledgers to be sure (then nothing changes), else
 * { from, to (UTC ms), from_idx, covers_all, sign ('same' | 'opposite'), tied, tested, tie:[per ledger] }.
 */
const _periodCache = new WeakMap();   // vouchers array -> { ledgers, out }
const monthIdx = (dt) => dt.getUTCFullYear() * 12 + dt.getUTCMonth();
const fyStartMs = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1, 3, 1); };
const dayIso = (ms) => new Date(ms).toISOString().slice(0, 10);
function countedOnce(vouchers) {
  const seen = new Set(), out = [];
  for (const v of vouchers || []) {
    if (!v || v.is_cancelled === true || isNonAccounting(v.voucher_base || v.voucher_type)) continue;
    if (v.tally_guid) { if (seen.has(v.tally_guid)) continue; seen.add(v.tally_guid); }
    const dt = parseDate(v.date);
    if (dt) out.push([v, dt]);
  }
  return out;
}
function balancePeriod(ledgers, vouchers) {
  if (!Array.isArray(vouchers) || !vouchers.length || !Array.isArray(ledgers)) return null;
  const hit = _periodCache.get(vouchers);
  if (hit && hit.ledgers === ledgers) return hit.out;
  const out = findBalancePeriod(ledgers, vouchers);
  _periodCache.set(vouchers, { ledgers, out });
  return out;
}
function findBalancePeriod(ledgers, vouchers) {
  const rows = countedOnce(vouchers);
  let lo = null, hi = null;
  for (const [, dt] of rows) { const i = monthIdx(dt); if (lo == null || i < lo) lo = i; if (hi == null || i > hi) hi = i; }
  if (lo == null) return null;
  const n = hi - lo + 1;
  if (n > 120) return null;
  const byLedger = new Map();   // nameKey -> movement per month
  for (const [v, dt] of rows) {
    const i = monthIdx(dt) - lo;
    for (const e of Array.isArray(v.entries) ? v.entries : []) {
      if (!e || !e.ledger) continue;
      const k = nameKey(e.ledger);
      let a = byLedger.get(k);
      if (!a) { a = new Float64Array(n); byLedger.set(k, a); }
      a[i] += num(e.amount);
    }
  }
  const seenL = new Set(), cand = [];
  for (const l of ledgers) {
    if (!l || !l.name || l.opening_balance == null || l.closing_balance == null) continue;
    const k = nameKey(l.name);
    if (seenL.has(k) || !byLedger.has(k)) continue;
    seenL.add(k);
    const m = byLedger.get(k), pre = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + m[i];
    cand.push({ l, pre, delta: num(l.closing_balance) - num(l.opening_balance) });
  }
  if (cand.length < 5) return null;
  const starts = [0];
  for (let i = 1; i < n; i++) if ((lo + i) % 12 === 3) starts.push(i);
  const fits = (delta, mv) => Math.abs(delta - mv) <= Math.max(1, 0.0002 * Math.max(Math.abs(delta), Math.abs(mv)));
  let best = null, anyTie = 0;
  const scores = [];
  const tiedSomewhere = new Uint8Array(cand.length);
  for (const s of starts) {
    for (let e = s; e < n; e++) {
      let same = 0, opp = 0;
      const ta = new Uint8Array(cand.length), tb = new Uint8Array(cand.length);
      for (let c = 0; c < cand.length; c++) {
        const mv = cand[c].pre[e + 1] - cand[c].pre[s];
        const a = fits(cand[c].delta, mv), b = fits(cand[c].delta, -mv);
        if (a) { same++; ta[c] = 1; }
        if (b) { opp++; tb[c] = 1; }
        if (a || b) tiedSomewhere[c] = 1;
      }
      const w = { s, e, score: Math.max(same, opp), sign: same >= opp ? 'same' : 'opposite', ties: same >= opp ? ta : tb };
      scores.push(w);
      // Equal scores: the later end (nothing was entered in between), then the earlier start.
      if (!best || w.score > best.score || (w.score === best.score && (w.e > best.e || (w.e === best.e && w.s < best.s)))) best = w;
    }
  }
  for (let c = 0; c < cand.length; c++) anyTie += tiedSomewhere[c];
  // Only on clear evidence: most of the ledgers that tie to any period tie to this one, and no other period
  // explains ledgers that this one cannot. (A shorter period inside the best one ties a subset of the same
  // ledgers: with EMIs entered ahead, "April to October" ties everything "April to March" does except the
  // three EMI ledgers. That is the same answer, not a rival; counting it as one made detection fail on a
  // current-year file with older history beside it, 11 Oct 2026.)
  let rival = 0;
  for (const w of scores) {
    if (w === best) continue;
    let only = 0;
    for (let c = 0; c < cand.length; c++) if (w.ties[c] && !best.ties[c]) only++;
    if (only > rival) rival = only;
  }
  if (best.score < 5 || best.score < 0.5 * anyTie || rival > Math.max(2, 0.05 * best.score)) return null;
  const sg = best.sign === 'same' ? 1 : -1;
  const tie = cand.map((c) => {
    const mv = c.pre[best.e + 1] - c.pre[best.s];
    return { ledger: c.l.name, vouchers_movement: r2(Math.abs(mv)), tally_movement: r2(Math.abs(c.delta)), ok: fits(c.delta, sg * mv) };
  });
  const y = (i) => Math.floor((lo + i) / 12), m = (i) => (lo + i) % 12;
  const fromMs = Date.UTC(y(best.s), m(best.s), 1), toMs = Date.UTC(y(best.e), m(best.e) + 1, 0);
  // Entries Tally's balances prove deleted (deletedInTally): set aside, and the ledgers they touched now tie.
  let deleted = [];
  try {
    const led = new Map(cand.map((c) => [nameKey(c.l.name), c.delta]));
    const inWin = rows.filter(([, dt]) => dt.getTime() >= fromMs && dt.getTime() <= toMs);
    deleted = deletedInTally(led, inWin, sg, balancesReadAt(ledgers));
    if (deleted.length) {
      const back = new Map();
      for (const v of deleted) for (const e of Array.isArray(v.entries) ? v.entries : []) if (e && e.ledger) back.set(nameKey(e.ledger), (back.get(nameKey(e.ledger)) || 0) + num(e.amount));
      for (const t of tie) { const k = nameKey(t.ledger); if (!back.has(k)) continue; const c = cand.find((x) => nameKey(x.l.name) === k); const mv = c.pre[best.e + 1] - c.pre[best.s] - back.get(k); t.vouchers_movement = r2(Math.abs(mv)); t.ok = fits(c.delta, sg * mv); }
    }
  } catch (e) { deleted = []; }
  return {
    from: fromMs, to: toMs,
    from_idx: best.s, covers_all: best.s === 0 && best.e === n - 1,
    sign: best.sign, tied: tie.filter((t) => t.ok).length, tested: cand.length, tie, deleted
  };
}

/**
 * Entries Tally has deleted that Margyn still holds (2026-10-11).
 *
 * The agent hears of a deleted voucher only on a full read (at most once in 20 hours); until then Margyn's copy
 * keeps it. Tally's own balances already leave it out, so the ledgers it touched stop matching their entries
 * by exactly its amounts. Care Hygiene: a Payment of 23,377 to AMI SURGICAL was replaced by a Receipt on
 * 8 Oct and the deleted Payment left the Kotak ledger 23,377 out; last year two journals (20,000 and 18,800)
 * left running costs 38,800 over Tally.
 *
 * A voucher is set aside only when Tally's balances prove it: one of its ledgers is out by exactly its line,
 * its other ledgers are out the same way by at least their lines, and after setting aside everything found
 * EVERY ledger those vouchers touched matches Tally to the rupee. If that last test fails, nothing is set aside.
 * `led`: nameKey -> closing less opening; `rows`: [voucher, date] of that company file within the period.
 */
function deletedInTally(led, rows, sg, readAt) {
  const mv = new Map(), on = new Map();   // ledger -> movement; ledger -> voucher indices
  const lines = rows.map(([v]) => { const m = new Map(); for (const e of Array.isArray(v.entries) ? v.entries : []) { if (!e || !e.ledger) continue; const k = nameKey(e.ledger); m.set(k, (m.get(k) || 0) + num(e.amount)); } return m; });
  lines.forEach((m, i) => { for (const [k, a] of m) { mv.set(k, (mv.get(k) || 0) + a); if (led.has(k)) { if (!on.has(k)) on.set(k, []); on.get(k).push(i); } } });
  const gap = new Map();
  for (const [k, delta] of led) { const g = delta - sg * (mv.get(k) || 0); if (Math.abs(g) > 1) gap.set(k, g); }
  if (!gap.size || gap.size > 60) return [];
  const removed = [], gone = new Set(), touched = new Set();
  const dayOf = (i) => String(rows[i][0].date || '').replace(/-/g, '').slice(0, 8);
  const sig = (i) => dayOf(i) + '|' + (rows[i][0].voucher_type || '') + '|' + [...lines[i]].map(([k, a]) => k + ':' + Math.round(a)).sort().join('|');
  let twins = null;
  const isTwin = (i) => { if (!twins) { twins = new Map(); lines.forEach((m, j) => twins.set(sig(j), (twins.get(sig(j)) || 0) + 1)); } return twins.get(sig(i)) > 1; };
  const likelier = (i, j) => {
    // One full read takes several minutes, so entries stamped within two hours of each other came together.
    const gapMs = Date.parse(rows[i][0].synced_at || '') - Date.parse(rows[j][0].synced_at || '');
    if (Math.abs(gapMs) > 2 * 3600000) return gapMs < 0;
    if (isTwin(i) !== isTwin(j)) return isTwin(i);
    return dayOf(i) > dayOf(j);
  };
  for (let round = 0; round < 12; round++) {
    let pick = -1;
    for (const [k, g] of gap) {
      for (const i of on.get(k) || []) {
        // Tally still had it when it was read, after the balances were: a new entry, not a deleted one.
        if (gone.has(i) || (readAt != null && Date.parse(rows[i][0].synced_at || '') >= readAt)) continue;
        const m = lines[i];
        if (Math.abs(g + sg * m.get(k)) > 1) continue;                       // this ledger is out by exactly this line
        let fits = true, legs = 0;
        for (const [j, a] of m) {
          if (!led.has(j)) continue;                                         // Tally sent no balance for it: can't be tested
          legs++;
          const gj = gap.get(j) || 0;
          if (j !== k && !(Math.sign(gj) === Math.sign(-sg * a) && Math.abs(gj) >= Math.abs(a) - 1)) { fits = false; break; }
        }
        // Several entries can fit (the same round amount paid on many dates). The one Tally has stopped sending is the
        // one read longest ago; read together, one entered twice on a day comes first, then the most recent (what
        // gets corrected), so an old payment isn't dropped from the history in place of a new one.
        if (fits && legs >= 2 && (pick < 0 || likelier(i, pick))) pick = i;
      }
      if (pick >= 0) break;
    }
    if (pick < 0) break;
    gone.add(pick); removed.push(rows[pick][0]);
    for (const [j, a] of lines[pick]) { if (!led.has(j)) continue; touched.add(j); const g = (gap.get(j) || 0) + sg * a; if (Math.abs(g) > 1) gap.set(j, g); else gap.delete(j); }
  }
  for (const j of touched) if (gap.has(j)) return [];                          // not proven: leave everything as it is
  return removed;
}
const asSetAside = (v, file) => ({ type: v.voucher_type || null, number: v.voucher_number || null, date: v.date ? String(v.date).slice(0, 10) : null, party: v.party_name || null, amount: r2(Math.abs(num(v.amount))), file: file || v.company_name || null });
/* The same for an older year's file: its own ledgers against its own entries over its whole year. */
const _priorGone = new WeakMap();   // priorLedgers array -> { vouchers, out }
function deletedInPriorFiles(priorLedgers, vouchers, sign) {
  if (!Array.isArray(priorLedgers) || !priorLedgers.length) return [];
  const hit = _priorGone.get(priorLedgers);
  if (hit && hit.vouchers === vouchers) return hit.out;
  const out = [];
  const byCo = new Map();
  for (const l of priorLedgers) { if (!l || !l.name || !l.company_name || l.opening_balance == null || l.closing_balance == null) continue; if (!byCo.has(l.company_name)) byCo.set(l.company_name, new Map()); byCo.get(l.company_name).set(nameKey(l.name), num(l.closing_balance) - num(l.opening_balance)); }
  const all = countedOnce(vouchers);
  for (const [co, led] of byCo) {
    const rows = all.filter(([v]) => v.company_name === co);
    if (!rows.length) continue;
    for (const v of deletedInTally(led, rows, sign === 'opposite' ? -1 : 1)) out.push(v);
  }
  _priorGone.set(priorLedgers, { vouchers, out });
  return out;
}

/**
 * Balances brought to today when Tally's period is not "first synced entry to today or later". Opening balances
 * move back to the first synced entry and closing balances forward to today (or back to today when the period
 * runs past it), using the synced entries, so every reader's "opening plus the entries is the closing" holds
 * again. Returns null when the period is unknown or already fits (the reading below, with its guard, is kept).
 */
function alignToToday(ledgers, vouchers, now, known) {
  const bp = known !== undefined ? known : balancePeriod(ledgers, vouchers);
  if (!bp) return null;
  const today = todayIstMs(now);
  if (bp.from_idx === 0 && bp.to >= today) return null;
  const sg = bp.sign === 'same' ? 1 : -1;
  const before = new Map(), after = new Map(), beyond = new Map();
  let carried = 0;
  for (const [v, dt] of countedOnce(vouchers)) {
    const t = dt.getTime();
    const into = t < bp.from ? before : t > bp.to && t <= today ? after : t > today && t <= bp.to ? beyond : null;
    if (!into) continue;
    if (into === after) carried++;
    for (const e of Array.isArray(v.entries) ? v.entries : []) {
      if (!e || !e.ledger) continue;
      const k = nameKey(e.ledger);
      into.set(k, (into.get(k) || 0) + num(e.amount));
    }
  }
  const past = [], future = [];
  for (const v of vouchers || []) {
    const d = v && parseDate(v.date);
    if (d && d.getTime() > today) future.push(v); else past.push(v);
  }
  // Balances that start at the first synced entry with nothing entered after them need nothing done.
  if (bp.from_idx === 0 && !carried && !future.length) return null;
  // Carrying forward is only as good as the entries it carries. When invoices are known to be missing after
  // the balance date (invoiceGaps), cash, bank, overdraft and loan balances are NOT carried: they are small
  // next to the entries that move them, so a few hundred missing vouchers turn them into nonsense (Care
  // Hygiene, 11 Oct 2026: cash came out at -6.1 L with half of April missing). They stay as Tally last gave
  // them, dated. Customer and supplier balances are large next to the gap and are still carried.
  let incomplete = false;
  if (bp.to < today && carried > 0) {
    try { const g = invoiceGaps(vouchers, today); incomplete = !!(g && g.short_months.some((k) => k > dayIso(bp.to).slice(0, 7))); } catch (e) { incomplete = false; }
  }
  let heldCash = 0;
  if (beyond.size) {
    // Only the later entries each balance really includes come off it.
    const within = (v, lo, hi) => { const d = v && parseDate(v.date); return !!d && d.getTime() >= lo && d.getTime() <= hi; };
    for (const [k, y] of laterEntriesIn(ledgers, past.filter((v) => within(v, bp.from, bp.to)), future.filter((v) => within(v, bp.from, bp.to)), sg)) beyond.set(k, y);
  }
  const adj = (ledgers || []).map((l) => {
    if (!l || !l.name) return l;
    const k = nameKey(l.name);
    const b = before.get(k) || 0, a = after.get(k) || 0, y = beyond.get(k) || 0;
    if (!b && !a && !y) return l;
    const o = Object.assign({}, l, { tally_opening_balance: l.opening_balance, tally_closing_balance: l.closing_balance });
    // The opening Tally gave is as at the start of ITS period; readers that check a year against its own opening need it.
    if (l.opening_balance != null && b) { o.opening_balance = r2(num(l.opening_balance) - sg * b); o.period_opening_balance = l.opening_balance; o.period_from = dayIso(bp.from); }
    const hold = incomplete && guardLedger(l);
    if (hold && a) { o.held_at = dayIso(bp.to); heldCash++; }
    if (l.closing_balance != null && (a || y)) o.closing_balance = r2(num(l.closing_balance) + sg * ((hold ? 0 : a) - y));
    if (y) o.future_entries_backed_out = r2(y);
    return o;
  });
  const rolled = bp.to < today && carried > 0;
  return {
    ledgers: adj, vouchers: past, future,
    guard: { decision: rolled ? 'rolled_forward' : 'backed_out', checked: 0, with_future: 0, to_today: 0, unclear: 0, ledgers: [] },
    balances: { from: dayIso(bp.from), to: dayIso(bp.to), sign: bp.sign, tied: bp.tied, tested: bp.tested, rolled_forward: rolled, carried_vouchers: carried, aligned: true, entries_incomplete: incomplete, cash_held: heldCash > 0, tie: bp.tie }
  };
}

/**
 * Ledgers renamed in Tally after Margyn read their entries (Care Hygiene, 12-13 Oct 2026: a payment of 3,965
 * was entered against "CHAMUNDA PACKGING", then the accountant fixed the spelling to "CHAMUNDA PACKAGING").
 * Tally moves the old entries to the new name without altering them, so the agent never sends them again and
 * Margyn's copy keeps a ledger name Tally no longer has: the bill looked unpaid and the supplier 3,965 out.
 *
 * An entry moves to the new name only when Tally's balances prove it: the old name has no ledger in the books
 * (this year's file or an older one); exactly one ledger with a balance is out by exactly the old name's
 * movement over the period Tally's balances cover, in the same file, and moving it makes that ledger tie to
 * the rupee. Under 1,000 a similar name is also required, since an equal gap could be chance. Nothing else
 * is touched. Returns { vouchers (the same array when nothing moved), renamed: [{ from, to, entries, amount }] }.
 */
function renamedInTally(ledgers, vouchers, bp, priorLedgers) {
  const none = { vouchers, renamed: [] };
  if (!bp || bp.from == null || bp.to == null || !Array.isArray(vouchers) || !vouchers.length) return none;
  const sg = bp.sign === 'opposite' ? -1 : 1;
  const known = new Set(), byKey = new Map();
  for (const l of [].concat(ledgers || [], priorLedgers || [])) if (l && l.name) known.add(nameKey(l.name));
  for (const l of ledgers || []) {
    if (!l || !l.name || l.opening_balance == null || l.closing_balance == null) continue;
    const k = nameKey(l.name); if (!byKey.has(k)) byKey.set(k, { l, delta: num(l.closing_balance) - num(l.opening_balance), mv: 0 });
  }
  const orphans = new Map();   // old name -> { name, mv, n, companies }
  for (const [v, dt] of countedOnce(vouchers)) {
    const t = dt.getTime(), inWin = t >= bp.from && t <= bp.to;
    for (const e of Array.isArray(v.entries) ? v.entries : []) {
      if (!e || !e.ledger) continue;
      const k = nameKey(e.ledger);
      if (byKey.has(k)) { if (inWin) byKey.get(k).mv += num(e.amount); continue; }
      if (known.has(k)) continue;
      const o = orphans.get(k) || { name: e.ledger, mv: 0, n: 0, companies: new Set() };
      if (inWin) o.mv += num(e.amount);
      o.n++; o.companies.add(v.company_name || null); orphans.set(k, o);
    }
  }
  if (!orphans.size || orphans.size > 50) return none;
  const compact = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const near = (a0, b0) => {   // edit distance at most 2 (3 for long names)
    const a = compact(a0), b = compact(b0), max = Math.max(a.length, b.length) >= 15 ? 3 : 2;
    if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > max) return false;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i]; let best = i;
      for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); if (cur[j] < best) best = cur[j]; }
      if (best > max) return false;
      prev = cur;
    }
    return prev[b.length] <= max;
  };
  const map = new Map(), renamed = [], used = new Set();
  for (const [k, o] of orphans) {
    if (Math.abs(o.mv) < 1) continue;
    const fits = [];
    for (const [tk, t] of byKey) {
      if (used.has(tk)) continue;
      if (t.l.company_name && !o.companies.has(t.l.company_name) && !o.companies.has(null)) continue;
      const gap = t.delta - sg * t.mv;
      if (Math.abs(gap) > 1 && Math.abs(gap - sg * o.mv) <= 1) fits.push(t);
    }
    const similar = fits.filter((t) => near(o.name, t.l.name));
    const pick = similar.length === 1 ? similar[0] : fits.length === 1 && Math.abs(o.mv) >= 1000 ? fits[0] : null;
    if (!pick) continue;
    used.add(nameKey(pick.l.name)); map.set(k, pick.l.name);
    renamed.push({ from: o.name, to: pick.l.name, entries: o.n, amount: r2(Math.abs(o.mv)), similar_name: near(o.name, pick.l.name) });
  }
  if (!map.size) return none;
  const out = vouchers.map((v) => {
    if (!v || !Array.isArray(v.entries) || !v.entries.some((e) => e && e.ledger && map.has(nameKey(e.ledger)))) return v;
    const party = v.party_name && map.has(nameKey(v.party_name)) ? map.get(nameKey(v.party_name)) : v.party_name;
    return Object.assign({}, v, { party_name: party,
      entries: v.entries.map((e) => (e && e.ledger && map.has(nameKey(e.ledger)) ? Object.assign({}, e, { ledger: map.get(nameKey(e.ledger)), renamed_from: e.ledger }) : e)) });
  });
  return { vouchers: out, renamed };
}

/**
 * The books as of today (India date). Tally's closing balances take in every entry in the financial year,
 * including ones dated in the future: on 3 Oct Care Hygiene's accountant entered the Kotak loan EMIs for
 * Oct-Mar in advance, and Tally's bank balance dropped by all six (₹9.45 L) at once, so Margyn showed ₹4.38 L
 * of cash when the bank had about ₹13.8 L. Entries dated after today are taken out of the vouchers and backed
 * out of each ledger's closing balance. Tally's balances share the entries' sign ('same', the default); books whose
 * balances carry debit as positive while entries carry it as negative (Zoho, Odoo adapters: `balance_convention:
 * 'opposite'`) add the entries back instead.
 *
 * The tie-out guard (2026-10-07). Backing out assumes Tally's closing balances run to the end of the year. The
 * agent's ledger request sends no SVTODATE, so Tally uses the company's current period; if that period ends today,
 * the closing balances already leave the later entries out and backing them out again would overstate cash. So
 * for cash, bank, overdraft and loan ledgers that later entries touch, the opening balance plus the synced entries
 * up to today is compared with Tally's closing balance both ways. When the closing only ties WITHOUT the later
 * entries (and no ledger ties with them), nothing is backed out (`guard.decision: 'kept'`), and the books health
 * check raises it. opts.decision ('kept' | 'backed_out') applies a decision made earlier on the full books (the
 * Cash page summary reads only the later entries, so it can't run the guard itself).
 * Returns { ledgers, vouchers, future, guard } where future lists the entries waiting for their date.
 * When Tally's balances cover some other period than the synced entries, alignToToday (above) brings them to
 * today from the entries instead and `balances` says which period Tally used.
 */
function asOfToday(ledgers, vouchers, now, convention, opts) {
  // Entries that reached Margyn after Tally's balances were read: the balances are brought up to them before anything
  // else is judged from the two together (balancesBehind).
  let behind = null;
  try { behind = balancesBehind(ledgers, vouchers, now, convention); } catch (e) { behind = null; }
  if (behind) ledgers = behind.ledgers;
  // Entries Tally's own balances prove deleted are set aside first, for this year's file and older ones.
  // Where the balances stop was settled with the new entries in view: it isn't guessed again from the corrected ones.
  const period = () => { const b = balancePeriod(ledgers, vouchers); return b && behind ? Object.assign({}, b, { to: Number.isFinite(behind.end) ? behind.end : Math.max(b.to, behind.last) }) : b; };
  let bp0 = period();
  // Ledgers renamed in Tally after their entries were read: the entries move to the new name when Tally's balances prove it.
  const ren = renamedInTally(ledgers, vouchers, bp0, opts && opts.priorLedgers);
  if (ren.renamed.length) { vouchers = ren.vouchers; bp0 = period(); }
  const gone = [].concat((bp0 && bp0.deleted) || [], deletedInPriorFiles(opts && opts.priorLedgers, vouchers, (bp0 && bp0.sign) || (convention === 'opposite' ? 'opposite' : 'same')));
  const setAside = gone.map((v) => asSetAside(v));
  if (gone.length) { const drop = new Set(gone); vouchers = (vouchers || []).filter((v) => !drop.has(v)); }
  const done = (r) => Object.assign(r, { set_aside: setAside, renamed: ren.renamed, behind: behind && behind.any ? { entries: behind.entries, moved: behind.moved, unsettled: behind.unsettled, new_accounts: behind.new_accounts } : null });
  const aligned = alignToToday(ledgers, vouchers, now, bp0);
  const stopsToday = behind && behind.end === todayIstMs(now);
  if (aligned) { if (stopsToday && !aligned.balances.rolled_forward) aligned.guard.decision = 'kept'; return done(aligned); }
  const dir = convention === 'opposite' ? 1 : -1;
  const today = todayIstMs(now);
  const past = [], future = [];
  for (const v of vouchers || []) {
    const d = v && parseDate(v.date);
    if (d && d.getTime() > today) future.push(v); else past.push(v);
  }
  if (!future.length) return done({ ledgers: ledgers || [], vouchers: vouchers || [], future, guard: { decision: 'not_needed', checked: 0, ledgers: [] } });
  const move = new Map();
  for (const v of future) {
    if (v.is_cancelled === true || isNonAccounting(v.voucher_base || v.voucher_type)) continue;   // an order dated ahead never was in a balance
    for (const e of Array.isArray(v.entries) ? v.entries : []) {
      if (!e || !e.ledger) continue;
      const k = nameKey(e.ledger);
      move.set(k, (move.get(k) || 0) + num(e.amount));
    }
  }
  const guard = tieOutGuard(ledgers, past, move, convention);
  if (behind && (stopsToday || behind.end === Infinity)) guard.decision = stopsToday ? 'kept' : 'backed_out';
  const forced = opts && (opts.decision === 'kept' || opts.decision === 'backed_out') ? opts.decision : null;
  if (forced) { guard.decision = forced; guard.forced = true; }
  if (guard.decision === 'kept') return done({ ledgers: ledgers || [], vouchers: past, future, guard });
  const inIt = forced ? new Map() : laterEntriesIn(ledgers, past, future, -dir);
  const adj = (ledgers || []).map((l) => {
    const m = l && l.closing_balance != null ? (inIt.has(nameKey(l.name)) ? inIt.get(nameKey(l.name)) : move.get(nameKey(l.name))) : null;
    return m ? Object.assign({}, l, { closing_balance: Math.round((num(l.closing_balance) + dir * m) * 100) / 100, future_entries_backed_out: Math.round(m * 100) / 100 }) : l;
  });
  return done({ ledgers: adj, vouchers: past, future, guard });
}

/** When Tally's balances were read (ms), or null when the rows don't say. */
function balancesReadAt(ledgers) {
  let at = null;
  for (const l of ledgers || []) { if (!l || l.history_only || !l.synced_at) continue; const t = Date.parse(l.synced_at); if (Number.isFinite(t) && (at == null || t > at)) at = t; }
  return at;
}

/** Do some of these amounts (newest first) add up to `target`? The newest few in a row, or any one, two or three. The amounts, or null. */
function addUpTo(amounts, target) {
  const a = amounts.slice(0, 14), hit = (t) => Math.abs(t - target) <= 1;
  let run = 0;
  for (let i = 0; i < amounts.length && i < 400; i++) { run += amounts[i]; if (hit(run)) return amounts.slice(0, i + 1); }
  for (let i = 0; i < a.length; i++) {
    if (hit(a[i])) return [a[i]];
    for (let j = i + 1; j < a.length; j++) {
      if (hit(a[i] + a[j])) return [a[i], a[j]];
      for (let q = j + 1; q < a.length; q++) if (hit(a[i] + a[j] + a[q])) return [a[i], a[j], a[q]];
    }
  }
  return null;
}

/**
 * Entries that arrived after the balances were read (23 Dec 2026).
 *
 * Each sync reads Tally's balances first and its entries a moment later, so an entry typed in between reaches Margyn
 * before the balances that include it, until the next sync. An invoice dated tomorrow was then taken off a balance that
 * never held it, and a customer read ₹79,650 low. One dated today left the balance behind the entries, and could be
 * mistaken for an entry deleted in Tally.
 *
 * Account by account: where opening + entries differs from Tally's balance by exactly entries stored since the balances
 * were (or by an edit to one, the same amount on both its sides), the balance is brought up to them. A difference those
 * entries touch but don't explain is left as Tally gave it and named in `unsettled`, and figureCheck.js holds the figure.
 * An account with no such entry is never changed. `end` is where the balances stop. Returns null when
 * the rows don't say when they were read, or nothing is newer.
 */
function balancesBehind(ledgers, vouchers, now, convention) {
  const readAt = balancesReadAt(ledgers);
  if (readAt == null) return null;
  const isLate = (v) => Date.parse(v.synced_at || '') >= readAt;
  if (!(vouchers || []).some((v) => v && isLate(v))) return null;
  const bp = balancePeriod(ledgers, vouchers), sg = bp ? (bp.sign === 'same' ? 1 : -1) : convention === 'opposite' ? -1 : 1;
  const today = todayIstMs(now), once = countedOnce(vouchers);
  // Tally's balances may stop at today (tieOutGuard): then no later entry belongs in them, however new.
  const ahead = new Map();
  for (const [v, dt] of once) if (dt.getTime() > today) for (const e of v.entries || []) if (e && e.ledger) ahead.set(nameKey(e.ledger), (ahead.get(nameKey(e.ledger)) || 0) + num(e.amount));
  const toToday = ahead.size > 0 && tieOutGuard(ledgers, once.filter(([, dt]) => dt.getTime() <= today).map(([v]) => v), ahead, convention).decision === 'kept';
  const known = new Set((ledgers || []).filter((l) => l && l.name && !l.history_only).map((l) => nameKey(l.name)));
  // Tally numbers entries in the order they were made; the newest are the likeliest to have missed the balances.
  const order = (v) => { const m = /-([0-9a-f]{8})$/i.exec(String(v.tally_guid || '')); return m ? parseInt(m[1], 16) : 0; };
  const newest = once.filter(([v]) => isLate(v)).sort(([a], [b]) => order(b) - order(a) || String(b.synced_at).localeCompare(String(a.synced_at)) || String(b.date).localeCompare(String(a.date)));
  /** Read the balances as holding everything dated from lo to hi: what each lacks, and whether the new entries explain it. */
  const settle = (lo, hi) => {
    const inIt = ([, dt]) => dt.getTime() >= lo && dt.getTime() <= hi, mv = new Map(), on = new Map(), gap = new Map(), moved = new Map(), unsettled = [];
    for (const [v] of once.filter(inIt)) for (const e of Array.isArray(v.entries) ? v.entries : []) if (e && e.ledger) { const k = nameKey(e.ledger); mv.set(k, (mv.get(k) || 0) + num(e.amount)); }
    const late = newest.filter(inIt).map(([v]) => v);
    for (const v of late) { const m = new Map(); for (const e of Array.isArray(v.entries) ? v.entries : []) if (e && e.ledger) m.set(nameKey(e.ledger), (m.get(nameKey(e.ledger)) || 0) + num(e.amount)); for (const [k, a] of m) { if (!on.has(k)) on.set(k, []); on.get(k).push(a); } }
    const seen = new Set(); let untied = 0;
    for (const l of ledgers) {
      const k = l && l.name && !l.history_only ? nameKey(l.name) : null;
      if (!k || seen.has(k)) continue;
      seen.add(k);
      if (l.opening_balance == null || l.closing_balance == null || !mv.has(k)) continue;
      const short = mv.get(k) - sg * (num(l.closing_balance) - num(l.opening_balance));   // what the balance lacks, in the entries' own sign
      if (Math.abs(short) <= 1) continue;
      gap.set(k, short);
    }
    // An entry deleted in Tally can sit on the same account as a new one (a cancelled payment and today's receipts, both
    // on the bank). The other side of a deletion has no new entry on it and is out by exactly that entry: take it out of
    // the bank's difference too, and only if what is left there is then explained. deletedInTally proves it afterwards.
    const lost = new Map(), firm = [...gap].filter(([k]) => !on.has(k));
    if (firm.length && firm.length <= 50) {
      const lines = new Map(firm.map(([k]) => [k, []]));
      for (const q of once) if (inIt(q) && !isLate(q[0])) { const m = new Map(); for (const e of Array.isArray(q[0].entries) ? q[0].entries : []) if (e && e.ledger) m.set(nameKey(e.ledger), (m.get(nameKey(e.ledger)) || 0) + num(e.amount)); for (const [k, a] of m) if (lines.has(k) && Math.abs(a - gap.get(k)) <= 1) lines.get(k).push(m); }
      const used = new Set();
      for (const [k] of firm) {
        const m = lines.get(k).find((x) => !used.has(x) && [...x.keys()].every((j) => gap.has(j)) && [...x].some(([j]) => on.has(j)));
        if (m && !lost.has(k)) { used.add(m); for (const [j, a] of m) lost.set(j, (lost.get(j) || 0) + a); }
      }
      for (const [k, a] of lost) { const left = gap.get(k) - a; if (Math.abs(left) > 1 && !(on.has(k) && addUpTo(on.get(k), left))) { lost.clear(); break; } }
      for (const [k, a] of lost) { const left = gap.get(k) - a; if (Math.abs(left) <= 1) gap.delete(k); else gap.set(k, left); }
    }
    for (const k of [...gap.keys()]) if (!on.has(k)) { gap.delete(k); untied++; }
    for (const [k, short] of gap) if (addUpTo(on.get(k), short)) moved.set(k, short);
    // An edited entry: Tally's balances still hold its old amount, so both its sides are out by the same.
    if (late.length <= 300) for (const v of late) {
      const ks = [...new Set((v.entries || []).filter((e) => e && e.ledger).map((e) => nameKey(e.ledger)))].filter((k) => gap.has(k) && !moved.has(k));
      if (ks.length >= 2 && Math.abs(ks.reduce((t, k) => t + gap.get(k), 0)) <= 1) for (const k of ks) moved.set(k, gap.get(k));
    }
    for (const l of ledgers) if (l && l.name && !l.history_only && gap.has(nameKey(l.name)) && !moved.has(nameKey(l.name))) unsettled.push(l.name);
    return { late, moved, unsettled, untied: untied + unsettled.length };
  };
  // Where do the balances stop? A few new entries can make them look as if they stop at last month's end, or before the
  // entries dated ahead. Each reading is tried; the one that leaves the fewest accounts unexplained, then needs the
  // fewest brought up, is kept, and the usual reading when they are equal.
  const lo = bp ? bp.from : -Infinity, usual = toToday ? today : bp ? bp.to : Infinity;
  let best = null, end = usual;
  // This month's entries are all new, after older ones that aren't: the balances were read before them, not stopped at month end.
  const after = bp && bp.to < today && today - bp.to <= 45 * 86400000 ? once.filter(([, dt]) => dt.getTime() > bp.to) : [];
  const opened = after.length > 0 && after.every(([v]) => isLate(v)) && once.some(([v]) => !isLate(v));
  for (const hi of opened ? [today, Infinity, usual] : [usual, Infinity, today]) {
    const s = settle(lo, hi);
    if (opened && best && hi === usual && s.untied >= best.untied) continue;
    if (!best || s.untied < best.untied || (s.untied === best.untied && s.moved.size < best.moved.size)) { best = s; end = hi; }
  }
  const { late, moved, unsettled } = best;
  // An account made after the balances were read isn't in the list at all yet.
  const fresh = [];
  if (late.length <= 300) for (const v of late) { const k = nameKey(v.party_name); if (k && !known.has(k) && !fresh.some((x) => nameKey(x.name) === k)) fresh.push({ name: v.party_name, side: tradeKind(v.voucher_base || v.voucher_type) }); }
  const bad = new Set(unsettled.map(nameKey));
  return {
    ledgers: !moved.size && !bad.size ? ledgers : ledgers.map((l) => { const k = l && l.name && !l.history_only ? nameKey(l.name) : null;
      return k && moved.has(k) && l.closing_balance != null ? Object.assign({}, l, { closing_balance: r2(num(l.closing_balance) + sg * moved.get(k)), brought_up_by: r2(moved.get(k)) }) : k && bad.has(k) ? Object.assign({}, l, { unsettled: true }) : l; }),
    moved, unsettled, new_accounts: fresh, end, last: once.reduce((t, [, dt]) => Math.max(t, Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)), 0), any: !!(moved.size || unsettled.length || fresh.length),
    entries: late.filter((v) => (v.entries || []).some((e) => e && e.ledger && moved.has(nameKey(e.ledger)))).length
  };
}

/**
 * Which of the later-dated entries does each balance really include? Map(account -> amount to take off), only for
 * accounts where it isn't all of them: opening + entries to today is already the balance (none), or some later entry is
 * missing from it (deleted in Tally and still held here). Accounts it can't tell for are left out: all of them come off.
 */
function laterEntriesIn(ledgers, past, future, sg) {
  const lines = new Map(), mv = new Map(), out = new Map();
  for (const [v] of countedOnce(future)) for (const e of v.entries || []) if (e && e.ledger) { const k = nameKey(e.ledger); if (!lines.has(k)) lines.set(k, []); lines.get(k).push(num(e.amount)); }
  if (!lines.size) return out;
  for (const [v] of countedOnce(past)) for (const e of v.entries || []) if (e && e.ledger) { const k = nameKey(e.ledger); if (lines.has(k)) mv.set(k, (mv.get(k) || 0) + num(e.amount)); }
  for (const l of ledgers || []) {
    const k = l && l.name && !l.history_only ? nameKey(l.name) : null;
    if (!k || !lines.has(k) || l.opening_balance == null || l.closing_balance == null) continue;
    const all = lines.get(k).reduce((t, a) => t + a, 0), has = sg * (num(l.closing_balance) - num(l.opening_balance)) - (mv.get(k) || 0);
    if (Math.abs(all - has) <= 1) continue;
    if (Math.abs(has) <= 1) out.set(k, 0);
    else if (addUpTo(lines.get(k), all - has)) out.set(k, has);
  }
  return out;
}

/* Cash, bank, overdraft and loan ledgers: the ones whose balances the later entries (EMIs) move. */
function guardLedger(l) {
  const b = bucketFromParent(l.primary_group) || bucketFromParent(l.parent);
  if (b === 'cash' || b === 'bank' || b === 'bank_od') return true;
  if (b && b !== 'balance_sheet') return false;
  const g = String(l.parent || '') + ' ' + String(l.primary_group || '');
  return /\b(loans?|o\.?\s?d|overdraft|cash\s*credit)\b/i.test(g) && !/advance|asset/i.test(g);
}

/**
 * Does each such ledger's closing balance include the later entries? opening + entries to today (+ later ones)
 * against Tally's closing, in the balances' own sign convention. Per ledger: 'with_future' (only ties with
 * them), 'to_today' (only ties without), 'either' (too small to tell), 'neither' (entries missing from the sync).
 * decision 'kept' only when none ties with the later entries and more tie to today than tie neither way.
 */
function tieOutGuard(ledgers, past, futureMove, convention) {
  const s = convention === 'opposite' ? -1 : 1;
  const cand = (ledgers || []).filter((l) => l && l.name && l.opening_balance != null && l.closing_balance != null && guardLedger(l) && Math.abs(futureMove.get(nameKey(l.name)) || 0) >= 1);
  const out = { decision: 'backed_out', checked: cand.length, with_future: 0, to_today: 0, unclear: 0, ledgers: [] };
  if (!cand.length) return out;
  const want = new Set(cand.map((l) => nameKey(l.name)));
  const pastMove = new Map(), seen = new Set();
  for (const v of past || []) {
    if (!v || v.is_cancelled === true || isNonAccounting(v.voucher_base || v.voucher_type)) continue;
    if (v.tally_guid) { if (seen.has(v.tally_guid)) continue; seen.add(v.tally_guid); }
    for (const e of Array.isArray(v.entries) ? v.entries : []) {
      if (!e || !e.ledger) continue;
      const k = nameKey(e.ledger);
      if (want.has(k)) pastMove.set(k, (pastMove.get(k) || 0) + num(e.amount));
    }
  }
  for (const l of cand) {
    const k = nameKey(l.name);
    const O = num(l.opening_balance), C = num(l.closing_balance), P = pastMove.get(k) || 0, F = futureMove.get(k) || 0;
    const tol = Math.max(2, 0.0005 * (Math.abs(O) + Math.abs(C)));
    const offWith = Math.abs(C - O - s * (P + F)), offToday = Math.abs(C - O - s * P);
    const fit = offWith <= tol && offToday > tol ? 'with_future' : offToday <= tol && offWith > tol ? 'to_today' : offWith <= tol ? 'either' : 'neither';
    if (fit === 'with_future') out.with_future++; else if (fit === 'to_today') out.to_today++; else if (fit === 'neither') out.unclear++;
    out.ledgers.push({ name: l.name, fit, later_entries: Math.round(F * 100) / 100, off_with_later: Math.round((C - O - s * (P + F)) * 100) / 100 });
  }
  // Only on clear evidence: no ledger ties with the later entries, and more tie to today than don't tie at all.
  if (out.to_today > 0 && out.with_future === 0 && out.to_today > out.unclear) out.decision = 'kept';
  return out;
}

const SOURCE_NAMES = { tally: 'Tally', zoho: 'Zoho Books', odoo: 'Odoo' };

/* "Item margin rose ₹59,540 from Sep 2026 to Oct 2026, all from what and how much you sold." Only the parts that moved, each with ₹ and
   a sign (1 Nov 2026: it read "selling price 0, purchase cost 0, volume and mix 59,540"). Exported for tests. */
function bridgeLine(b, monthLabel) {
  const amt = (n) => '₹' + Math.abs(Math.round(n)).toLocaleString('en-IN');
  const d = b.margin_to - b.margin_from;
  const parts = [['prices', b.price_effect], ['purchase costs', b.cost_effect], ['volume and mix', b.volume_mix_effect]]
    .filter(([, v]) => Math.round(v) !== 0);
  const head = `Item margin ${d >= 0 ? 'rose' : 'fell'} ${amt(d)} from ${monthLabel(b.from_month)} to ${monthLabel(b.to_month)}`;
  if (!parts.length) return head + '.';
  if (parts.length === 1 && parts[0][0] === 'volume and mix') return head + ', all from what and how much you sold.';
  return head + ': ' + parts.map(([k, v]) => `${k} ${v >= 0 ? '+' : '−'}${amt(v)}`).join(', ') + '.';
}

/**
 * The GST in one entry: { out, in } = GST charged on sales and GST paid on purchases and costs.
 * Only entries that buy, sell or spend something carry GST. The month-end entry that sets input against output,
 * and the payment to the government, move the same tax ledgers but are not new GST: counted, they made a closed
 * month read near zero or as a refund (23 Dec 2026). Ledger names decide the side ("Input CGST", "PUR SGST @ 9%",
 * "SALE IGST @ 5%"); a plain "CGST" ledger goes by the kind of entry. TDS, TCS, income tax and the like are not GST.
 * lines: [{ ledger, amount (debit negative), bucket }]; kind: sales | credit_note | purchase | debit_note | anything else.
 */
const NOT_GST = /\b(tds|tcs|income\s*tax|advance\s*tax|professional\s*tax|p\s*tax|provident|p\.?f\.?|esic?|e\.s\.i\.?c?)\b/i;
const TAX_INTEREST = /\b(tds|tcs|gst|income\s*tax|professional\s*tax)\b/i;   // interest on a late tax payment, not on borrowing
const GST_NAME = /\b(gst|cgst|sgst|igst|utgst|rcm)\b/i;
const GST_IN = /\b(input|itc|inward)\b/i, GST_OUT = /\b(output|outward)\b/i, GST_BUY = /\b(pur|purch\w*)\b/i, GST_SELL = /\bsales?\b/i;
const tradeKind = (t) => (isCreditNote(t) ? 'credit_note' : isDebitNote(t) ? 'debit_note' : isSalesType(t) ? 'sales' : isPurchaseType(t) ? 'purchase' : null);
const TRADE_KIND = { sales: 'out', credit_note: 'out', purchase: 'in', debit_note: 'in' };
function gstOf(lines, kind) {
  const none = { out: 0, in: 0 };
  const tax = (lines || []).filter((l) => l && l.bucket === 'tax' && !NOT_GST.test(l.ledger || ''));
  if (!tax.length) return none;
  const trade = TRADE_KIND[kind];
  const side = (l) => {
    if (GST_IN.test(l.ledger)) return 'in';
    if (GST_OUT.test(l.ledger)) return 'out';
    if (trade) return trade;
    if (GST_BUY.test(l.ledger)) return 'in';
    if (GST_SELL.test(l.ledger)) return 'out';
    return num(l.amount) >= 0 ? 'out' : 'in';
  };
  const got = { out: 0, in: 0 };
  const moved = { out: 0, in: 0 };
  for (const l of tax) {
    const a = num(l.amount), s = side(l);
    if (s === 'out') got.out += a; else got.in += -a;
    moved[s] += Math.abs(a);
  }
  if (trade) return got;
  // A journal or payment: GST is at most 40% of the value it is charged on. More than that, and the entry is moving
  // the tax itself. Bank and cash lines are how it was paid, not what was bought.
  const rest = (lines || []).filter((l) => l && l.bucket !== 'tax' && !['bank', 'cash', 'bank_od'].includes(l.bucket));
  const base = rest.reduce((t, l) => t + Math.abs(num(l.amount)), 0);
  const cashSide = (lines || []).some((l) => l && ['bank', 'cash', 'bank_od'].includes(l.bucket));
  const real = base > 0 && Math.max(moved.out, moved.in) <= 0.45 * base;
  if (real) return cashSide ? { out: Math.max(0, got.out), in: Math.max(0, got.in) } : got;
  // Input credit given up: taken off the input ledger straight into a cost, nothing on the output side.
  if (!cashSide && !moved.out && got.in < 0 && rest.length && rest.every((l) => l.bucket === 'opex' || l.bucket === 'direct_expense' || l.bucket === 'purchases')) return got;
  return none;
}

function computeAnalytics(input) {
  const hint = input.balance_convention === 'same' || input.balance_convention === 'opposite' ? input.balance_convention : null;
  const today = asOfToday(input.ledgers, input.vouchers, input.now, hint, { priorLedgers: input.priorLedgers });
  input = Object.assign({}, input, { ledgers: today.ledgers, vouchers: today.vouchers });
  const B = today.balances || null;   // the period Tally's balances covered, when it had to be worked out
  const ledgers = dedupe(input.ledgers || [], (l) => (l && l.name ? nameKey(l.name) : null),
    (a, b) => a.closing_balance != null && b.closing_balance == null);
  // A renamed voucher type ("KANDIVALI SALE") is judged by the base type Tally rolls it up to, when we have it.
  const allVouchers = dedupe(input.vouchers || [], (v) => (v && v.tally_guid ? 'g:' + v.tally_guid : null))
    .map((v) => (v && v.voucher_base ? Object.assign({}, v, { voucher_type_name: v.voucher_type, voucher_type: v.voucher_base }) : v));
  const calibrated = calibrateBills(input.bills || [], allVouchers, { now: input.now });
  const bills = dedupe(calibrated.bills, (b) => (b ? (b.direction || '') + '|' + nameKey(b.party_name) + '|' + nameKey(b.bill_ref) : null));
  const syncRuns = input.syncRuns || [];
  const diagnostics = input.diagnostics && typeof input.diagnostics === 'object' ? input.diagnostics : null;
  const edition = input.edition || null;
  const overrides = input.overrides || {};
  const now = input.now ? new Date(input.now) : new Date();
  // Which books system this is: Tally unless the caller says otherwise (Zoho Books and Odoo books share this engine).
  const fromTally = !input.source || input.source === 'tally';
  const creditRate = input.creditRate != null ? input.creditRate : 0.12;

  const classes = classifyLedgers(ledgers, overrides, partyRolesFromVouchers(allVouchers));
  classes.set(nameKey(IMPLIED_SALES), { bucket: 'sales', confidence: 'group' });
  classes.set(nameKey(IMPLIED_PURCHASES), { bucket: 'purchases', confidence: 'group' });
  let impliedVouchers = 0;
  const prior = priorClassifier(input.priorLedgers, overrides, partyRolesFromVouchers(allVouchers));
  const cls = (name, company) => (company && prior(name, company)) || classes.get(name) || classes.get(nameKey(name)) || { bucket: 'unknown', confidence: 'unknown' };
  const coFy = new Map();   // company file -> the financial year its entries begin in
  const display = new Map();   // nameKey -> first spelling seen, for output
  const nonParty = new Set();  // ledgers that appear as something other than a voucher's party

  // ----- walk vouchers once -----
  const accounting = allVouchers.filter((v) => v && !isNonAccounting(v.voucher_type));
  const excludedTypes = {};
  allVouchers.forEach((v) => { if (v && isNonAccounting(v.voucher_type)) excludedTypes[v.voucher_type] = (excludedTypes[v.voucher_type] || 0) + 1; });
  const vouchers = accounting;
  const live = accounting.filter((v) => v.is_cancelled !== true);
  const cancelled = accounting.filter((v) => v.is_cancelled === true);

  const months = {};       // 'YYYY-MM' -> bucket sums (signed so +ve = good for profit? no: raw P&L amounts)
  const M = (k) => months[k] || (months[k] = {
    sales: 0, sales_returns: 0, purchases: 0, direct_expense: 0, direct_income: 0, opex: 0, other_income: 0,
    discounts: 0, freight: 0, tax_out: 0, tax_in: 0, tds_tcs: 0, vouchers: 0
  });
  const ledgerMove = new Map();              // ledger -> signed movement (tie-out)
  const ledgerMoveFy = new Map();            // the same, this financial year only (where the money goes)
  const ledgerActivity = new Map();          // ledger -> { n, abs }
  const customers = new Map();               // norm -> row
  const C = (name) => {
    const k = normParty(name) || '(no party)';
    if (!customers.has(k)) customers.set(k, { party: name || '(no party)', sales: 0, returns: 0, sales_90d: 0, billed_90d: 0, cost: 0, cost_known: 0, vouchers: 0 });
    return customers.get(k);
  };
  let minD = null, maxD = null;
  const asOf = now;
  // Totals are for one financial year (April to March), the year of the latest entry: books that carry two
  // years in one Tally company used to be added together (Care Hygiene: 18 months shown as one figure).
  let lastMs = null;
  for (const v of live) { const d = parseDate(v.date); if (d && (lastMs == null || d.getTime() > lastMs)) lastMs = d.getTime(); }
  const fyFrom = lastMs == null ? null : fyStartMs(lastMs);
  let minFy = null;
  // "The last 90 days" end where the data ends: after three days without a sync, a window to today would hold
  // three empty days and overstate days-to-pay.
  const dataEnd = input.dataAsOf && Date.parse(input.dataAsOf) < asOf.getTime() ? new Date(Date.parse(input.dataAsOf)) : asOf;
  const cut90 = new Date(dataEnd.getTime() - 90 * DAY);
  const win = { sales: 0, purchases: 0, direct_expense: 0, direct_income: 0, returns: 0, billed: 0 };   // last 90d
  const bought30 = new Map();   // vendor -> purchases in the last 30 days (are suppliers tracked bill by bill?)
  const cut30 = new Date(dataEnd.getTime() - 30 * DAY);
  let salesNoParty = 0;

  const items = {};        // item -> agg
  const itemMonth = {};    // 'item|month' -> { sq, sv, pq, pv }
  let itemsAvailable = false;
  let salesVouchersTotal = 0, salesVouchersWithItems = 0;

  for (const v of live) {
    const dt = parseDate(v.date);
    if (!dt) continue;
    if (!minD || dt < minD) minD = dt;
    if (!maxD || dt > maxD) maxD = dt;
    const mk = monthKey(dt);
    if (v.company_name && !coFy.has(v.company_name)) coFy.set(v.company_name, dayIso(fyStartMs(dt.getTime())));
    const m = M(mk); m.vouchers++;
    const in90 = dt >= cut90;
    const inFy = fyFrom == null || dt.getTime() >= fyFrom;
    if (inFy && (!minFy || dt < minFy)) minFy = dt;
    const entries = Array.isArray(v.entries) ? v.entries : [];
    const partyName = v.party_name || (entries.find((e) => e.is_party) || {}).ledger || null;
    let voucherSales = 0, voucherReturns = 0, voucherTax = 0;
    const gstLinesOf = [];

    const imp = impliedEntry(v, entries);
    if (imp) impliedVouchers++;
    for (const e of imp ? entries.concat([imp]) : entries) {
      const a = num(e.amount);
      const lk = nameKey(e.ledger);
      if (!e.implied) {
        if (!display.has(lk)) display.set(lk, e.ledger);
        if (!e.is_party) nonParty.add(lk);
        ledgerMove.set(lk, (ledgerMove.get(lk) || 0) + a);
        if (inFy) ledgerMoveFy.set(lk, (ledgerMoveFy.get(lk) || 0) + a);
        const act = ledgerActivity.get(lk) || { n: 0, abs: 0 };
        act.n++; act.abs += Math.abs(a); ledgerActivity.set(lk, act);
      }
      let { bucket, confidence } = cls(e.ledger, v.company_name);
      // A customer or vendor is never a P&L line, whatever its group name suggests. An account Tally itself keeps under
      // income or expenses is one, even as the "party" of a payment (rent paid straight from the bank, 23 Dec 2026).
      if (e.is_party && PL_BUCKETS.includes(bucket) && !placedForSure(confidence)) bucket = 'balance_sheet';
      const lname = String(e.ledger || '');
      gstLinesOf.push({ ledger: lname, amount: a, bucket });
      switch (bucket) {
        case 'sales':
          if (a >= 0) { m.sales += a; voucherSales += a; if (in90) win.sales += a; }
          else { m.sales_returns += -a; voucherReturns += -a; if (in90) { win.returns += -a; } }
          break;
        case 'purchases': m.purchases += -a; if (in90) win.purchases += -a; if (dt >= cut30 && partyName && -a > 0) bought30.set(nameKey(partyName), (bought30.get(nameKey(partyName)) || 0) - a); break;
        case 'direct_expense': m.direct_expense += -a; if (in90) win.direct_expense += -a; break;
        case 'direct_income': m.direct_income += a; if (in90) win.direct_income += a; break;
        case 'opex': m.opex += -a; break;
        case 'other_income': m.other_income += a; break;
        case 'tax':
          if (/\b(tds|tcs)\b/i.test(lname)) m.tds_tcs += a;
          else voucherTax += a;
          break;
        default: break;
      }
      if (PL_BUCKETS.includes(bucket)) {
        if (/discount/i.test(lname)) m.discounts += -a;
        if (/freight|carriage|cartage|transport|logistic|courier|delivery/i.test(lname) && (bucket === 'direct_expense' || bucket === 'opex' || bucket === 'purchases')) m.freight += -a;
      }
    }

    const g = gstOf(gstLinesOf, tradeKind(v.voucher_type));
    m.tax_out += g.out; m.tax_in += g.in;

    if (isSalesType(v.voucher_type) || isCreditNote(v.voucher_type)) {
      if (inFy || in90) {
        const c = C(partyName);
        if (inFy) { if (!partyName) salesNoParty++; c.sales += voucherSales; c.returns += voucherReturns; c.vouchers++; }
        // What the customer was billed, GST included: what they owe includes GST, so days-to-pay must too.
        if (in90) { c.sales_90d += voucherSales - voucherReturns; c.billed_90d += voucherSales - voucherReturns + voucherTax; win.billed += voucherSales - voucherReturns + voucherTax; }
      }
      if (isSalesType(v.voucher_type)) salesVouchersTotal++;
    }

    // ----- stock lines (only after the agent update) -----
    if (Array.isArray(v.items) && v.items.length) {
      itemsAvailable = true;
      const sign = isCreditNote(v.voucher_type) ? -1 : isDebitNote(v.voucher_type) ? -1 : 1;
      const isS = isSalesType(v.voucher_type) || isCreditNote(v.voucher_type);
      const isP = isPurchaseType(v.voucher_type) || isDebitNote(v.voucher_type);
      if (isSalesType(v.voucher_type)) salesVouchersWithItems++;
      if (isS || isP) {
        for (const it of v.items) {
          if (!it || !it.item) continue;
          const val = it.abs_amount != null ? num(it.abs_amount) : Math.abs(num(it.amount));
          const qty = num(it.qty);
          const a = items[it.item] || (items[it.item] = { item: it.item, unit: it.unit || null, sold_qty: 0, sold_value: 0, purchased_qty: 0, purchased_value: 0, cost_qty: 0, cost_value: 0 });
          const im = itemMonth[it.item + '|' + mk] || (itemMonth[it.item + '|' + mk] = { item: it.item, month: mk, sq: 0, sv: 0, pq: 0, pv: 0 });
          if (isS) { if (inFy) { a.sold_qty += sign * qty; a.sold_value += sign * val; } im.sq += sign * qty; im.sv += sign * val; }
          else { if (inFy) { a.purchased_qty += sign * qty; a.purchased_value += sign * val; } a.cost_qty += sign * qty; a.cost_value += sign * val; im.pq += sign * qty; im.pv += sign * val; }
        }
      }
    }
  }

  // ----- monthly P&L rows -----
  const monthKeys = Object.keys(months).sort();
  // The month the books have reached: when the last sync was in November, November isn't a closed month on 2 December.
  const currentMonth = monthKey(dataEnd);
  const pnl = monthKeys.map((k) => {
    const m = months[k];
    const net_sales = m.sales - m.sales_returns;
    const cogs_pre_stock = m.purchases + m.direct_expense;
    const gross_pre = net_sales + m.direct_income - cogs_pre_stock;
    const net_pre = gross_pre + m.other_income - m.opex;
    return {
      month: k,
      provisional: k >= currentMonth,
      partial_start: k === monthKeys[0] && !!minD && minD.getUTCDate() > 7,
      gross_sales: r2(m.sales), sales_returns: r2(m.sales_returns), net_sales: r2(net_sales),
      purchases: r2(m.purchases), direct_expense: r2(m.direct_expense), direct_income: r2(m.direct_income),
      cogs_pre_stock: r2(cogs_pre_stock),
      gross_profit_pre_stock: r2(gross_pre), gross_margin_pct_pre_stock: pct(gross_pre, net_sales),
      opex: r2(m.opex), other_income: r2(m.other_income),
      net_profit_pre_stock: r2(net_pre), net_margin_pct_pre_stock: pct(net_pre, net_sales),
      vouchers: m.vouchers
    };
  });
  // A closed month whose running costs are far below the other months usually has salaries,
  // rent and the like not booked yet. Flag it so its profit isn't read as final.
  {
    const closedRows = pnl.filter((r) => !r.provisional && !r.partial_start && r.net_sales > 0);
    for (const r of closedRows) {
      const others = closedRows.filter((o) => o !== r).map((o) => o.opex).sort((a, b) => a - b);
      if (others.length < 2) continue;
      const median = others[Math.floor(others.length / 2)];
      if (median > 0 && r.opex < 0.4 * median) { r.costs_incomplete = true; r.typical_opex = r2(median); }
    }
  }

  // ----- balance sign convention (inferred, never assumed silently) -----
  // Voucher amounts: negative = debit. Ledger balances: Tally's own flat value,
  // whose sign was never confirmed on a real credit balance. Compare a P&L
  // ledger's voucher movement with its opening->closing change to see which way
  // the data actually runs.
  let sameW = 0, oppW = 0, samples = 0;
  for (const l of ledgers) {
    if (!PL_BUCKETS.includes(cls(l.name).bucket)) continue;
    if (l.closing_balance == null) continue;
    const mv = ledgerMove.get(nameKey(l.name));
    if (mv == null || Math.abs(mv) < 1) continue;
    const delta = num(l.closing_balance) - num(l.opening_balance);
    if (Math.abs(Math.abs(delta) - Math.abs(mv)) > Math.max(1, 0.005 * Math.abs(mv))) continue;
    samples++;
    if (Math.sign(delta) === Math.sign(mv)) sameW += Math.abs(mv); else oppW += Math.abs(mv);
  }
  let signConv = 'unknown';
  if (samples >= 2 && sameW >= 0.8 * (sameW + oppW)) signConv = 'same';
  else if (samples >= 2 && oppW >= 0.8 * (sameW + oppW)) signConv = 'opposite';
  // Not enough evidence: the books' own declaration (balance_convention), else the connector docs' prior
  // (balances carry debit as positive, vouchers debit as negative).
  const effConv = signConv === 'unknown' ? (hint || 'opposite') : signConv;
  const balance_sign = { convention: signConv, effective: effConv, assumed: signConv === 'unknown', declared: hint, evidence_ledgers: samples };
  const debitPositive = (bal) => (effConv === 'same' ? -num(bal) : num(bal));

  // ----- stock adjustment (period level) -----
  const stockLedgers = ledgers.filter((l) => cls(l.name).bucket === 'stock');
  const stockWithBalance = stockLedgers.filter((l) => l.closing_balance != null);
  let stock = { available: false, reason: stockLedgers.length ? 'balance_not_returned' : 'no_stock_ledger' };
  if (stockWithBalance.length) {
    const closing = stockWithBalance.reduce((s, l) => s + Math.abs(num(l.closing_balance)), 0);
    const opening = stockWithBalance.reduce((s, l) => s + Math.abs(num(l.opening_balance)), 0);
    stock = {
      available: closing > 0 || opening > 0,
      opening: r2(opening), closing: r2(closing), change: r2(closing - opening),
      confidence: 'low',
      note: 'Stock-in-hand ledger as held in Tally. If stock is not auto-valued in Tally this can lag real stock; treat margin after stock adjustment as indicative.'
    };
    if (!stock.available) stock.reason = 'zero_balance';
  }
  // Tally's stock value is as at the end of the period its balances cover; no entry moves it, so it can't be
  // carried forward. Its movement belongs to that period's margin and to no other.
  const stockStale = !!(B && B.rolled_forward);
  const fyFromIso = fyFrom == null ? null : dayIso(fyFrom);
  const stockInFy = stock.available && (!B || (!stockStale && B.from >= fyFromIso));
  if (stock.available && B) Object.assign(stock, { as_at: stockStale ? B.to : null, period_from: B.from, period_to: B.to, applies_to_period: stockInFy });
  // Stale stock is carried to today from the item lines, if that sum reproduces Tally's own change for the
  // period its two values span (stockRoll). Otherwise it stays dated.
  let roll = null;
  if (stock.available && stockStale) {
    try { roll = stockRoll(allVouchers, { from: B.from, to: B.to }, todayIstMs(now), stock.opening, stock.closing); } catch (e) { roll = { ok: false, why: 'error: ' + e.message }; }
    stock.roll = roll;
    if (roll.ok) Object.assign(stock, { value_today: roll.value_today, change_since: roll.change_since, estimated: true });
  }
  const rolledStock = !!(roll && roll.ok);
  // This year's stock movement, when last year's closing is this year's opening.
  const rollInFy = rolledStock && fyFrom != null && dayIso(fyFrom - DAY) === B.to;

  // ----- cash: Tally's balance when it gave one, otherwise derived from vouchers -----
  // Sweep deposits count: the bank moves that money back into the current account on its own.
  const isSweep = (l) => /sweep/i.test(String(l.name || '')) && /deposit/i.test(String(l.parent || ''));
  // An overdrawn "HDFC OD A/C" kept under Bank Accounts is borrowing (booksEngine.isBorrowing lists it there), so it
  // isn't also negative cash. In credit it is money in the bank.
  const isOdBank = (l) => /\b(o\.?\s?d|overdraft|cash\s*credit)\b/i.test(String(l.name || '') + ' ' + String(l.parent || '')) && !/advance|\(\s*asset|\basset\b/i.test(String(l.parent || ''));
  const heldNow = (l) => (l.closing_balance != null ? debitPositive(l.closing_balance) : l.opening_balance != null ? debitPositive(l.opening_balance) - (ledgerMove.get(nameKey(l.name)) || 0) : null);
  const cashLedgers = ledgers.filter((l) => isSweep(l) || cls(l.name).bucket === 'cash' || (cls(l.name).bucket === 'bank' && !(isOdBank(l) && heldNow(l) != null && heldNow(l) < 0)));
  // A derived balance needs a known opening balance. With neither a closing nor an
  // opening balance from Tally there is nothing honest to show, so cash is unavailable.
  let cashTotal = 0, cashDerived = 0, cashUnresolved = 0;
  for (const l of cashLedgers) {
    if (l.closing_balance != null) cashTotal += debitPositive(l.closing_balance);
    else if (l.opening_balance != null) {
      cashTotal += debitPositive(l.opening_balance) + (-(ledgerMove.get(nameKey(l.name)) || 0));
      cashDerived++;
    } else cashUnresolved++;
  }
  const cash = cashLedgers.length && !cashUnresolved ? { total: r2(cashTotal), as_at: B && B.cash_held ? B.to : null, ledgers: cashLedgers.length, derived_from_vouchers: cashDerived,
    note: cashDerived ? 'Tally returned no closing balance for ' + cashDerived + ' of these ledgers, so their balance is opening plus voucher movement.' : 'Closing balances as returned by Tally. Overdraft accounts excluded.' } : null;

  // ----- cash, day by day (2026-10-04) -----
  // Margyn's own saved readings only start when an account starts using Margyn, and a reading saved from wrong
  // data stays wrong (Care Hygiene's 3 Oct readings said ₹4.38 L). The books have the whole year, so walk back
  // from today's balance through every entry on the cash ledgers: the balance at the end of each day.
  let cash_history = null;
  if (cash) {
    const cashKeys = new Set(cashLedgers.map((l) => nameKey(l.name)));
    const dayMove = new Map();
    for (const v of accounting) {
      if (!v || v.is_cancelled === true) continue;
      const dt = parseDate(v.date);
      if (!dt) continue;
      let m = 0;
      // Voucher amounts are always debit-negative, whichever way ledger balances run: money in = -amount.
      for (const e of Array.isArray(v.entries) ? v.entries : []) if (e && e.ledger && cashKeys.has(nameKey(e.ledger))) m += -num(e.amount);
      if (m) { const k = dt.toISOString().slice(0, 10); dayMove.set(k, (dayMove.get(k) || 0) + m); }
    }
    const days = [...dayMove.keys()].sort();
    if (days.length) {
      const todayKey = new Date(todayIstMs(now)).toISOString().slice(0, 10);
      const pts = [];
      let bal = cashTotal, d = new Date(todayIstMs(now));
      const first = Date.parse(days[0] + 'T00:00:00Z') - DAY;
      // End-of-day balance for every day from the day before the first entry to today.
      while (d.getTime() >= first) {
        const k = d.toISOString().slice(0, 10);
        pts.push({ date: k, cash: r2(bal) });
        bal -= dayMove.get(k) || 0;
        d = new Date(d.getTime() - DAY);
      }
      pts.reverse();
      cash_history = { as_of: todayKey, basis: 'Today\'s cash in Tally, worked back through every entry on the bank and cash ledgers (end of each day).', points: pts };
    }
  }

  // How many balance-sheet ledgers came back with no balance at all (connector lesson).
  const BS = ['debtor', 'creditor', 'bank', 'bank_od', 'cash', 'stock', 'balance_sheet', 'tax'];
  const bsLedgers = ledgers.filter((l) => BS.includes(cls(l.name).bucket));
  const bsMissing = bsLedgers.filter((l) => l.closing_balance == null).length;

  const fyMonth = fyFromIso ? fyFromIso.slice(0, 7) : '';
  const inFyMonth = (k) => k >= fyMonth;
  const sumRows = (rows) => rows.reduce((a, r) => {
    a.net_sales += r.net_sales; a.gross_sales += r.gross_sales; a.returns += r.sales_returns;
    a.cogs += r.cogs_pre_stock; a.direct_income += r.direct_income; a.opex += r.opex; a.other_income += r.other_income;
    return a;
  }, { net_sales: 0, gross_sales: 0, returns: 0, cogs: 0, direct_income: 0, opex: 0, other_income: 0 });
  const tot = sumRows(pnl.filter((r) => inFyMonth(r.month)));
  const gross_pre_total = tot.net_sales + tot.direct_income - tot.cogs;
  const stockAdj = stockInFy ? stock.change : rollInFy ? roll.change_since : 0;
  const stockKnown = stockInFy || rollInFy;
  const gross_adj_total = gross_pre_total + stockAdj;
  const period = {
    from: (minFy || minD) ? (minFy || minD).toISOString().slice(0, 10) : null,
    to: maxD ? maxD.toISOString().slice(0, 10) : null,
    gross_sales: r2(tot.gross_sales), sales_returns: r2(tot.returns), net_sales: r2(tot.net_sales),
    cogs_pre_stock: r2(tot.cogs),
    gross_profit_pre_stock: r2(gross_pre_total), gross_margin_pct_pre_stock: pct(gross_pre_total, tot.net_sales),
    gross_profit_after_stock: stockKnown ? r2(gross_adj_total) : null,
    gross_margin_pct_after_stock: stockKnown ? pct(gross_adj_total, tot.net_sales) : null,
    opex: r2(tot.opex), other_income: r2(tot.other_income),
    net_profit_after_stock: stockKnown ? r2(gross_adj_total + tot.other_income - tot.opex) : null,
    net_profit_pre_stock: r2(gross_pre_total + tot.other_income - tot.opex),
    net_margin_pct_after_stock: stockKnown ? pct(gross_adj_total + tot.other_income - tot.opex, tot.net_sales) : null,
    stock_estimated: rollInFy
  };
  // Each financial year on its own (the page shows last year beside this one). Stock movement goes to the year
  // Tally's balances cover.
  const years = [];
  {
    const by = new Map();
    for (const r of pnl) { const k = dayIso(fyStartMs(Date.parse(r.month + '-01T00:00:00Z'))); if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
    for (const [k, rows] of [...by.entries()].sort()) {
      const t = sumRows(rows), y = +k.slice(0, 4);
      const gp = t.net_sales + t.direct_income - t.cogs;
      const own = stock.available && (B ? B.from === k && B.to === (y + 1) + '-03-31' : k === fyFromIso);
      const est = !own && rollInFy && k === fyFromIso;
      const hasStock = own || est, sc = est ? roll.change_since : stock.change;
      years.push({
        fy: y + '-' + String((y + 1) % 100).padStart(2, '0'), from: k, months: rows.length, current: k === fyFromIso,
        net_sales: r2(t.net_sales), cogs_pre_stock: r2(t.cogs), gross_profit_pre_stock: r2(gp), gross_margin_pct_pre_stock: pct(gp, t.net_sales),
        stock_change: hasStock ? sc : null, stock_estimated: est,
        gross_margin_pct_after_stock: hasStock ? pct(gp + sc, t.net_sales) : null,
        opex: r2(t.opex), net_profit_pre_stock: r2(gp + t.other_income - t.opex),
        net_profit_after_stock: hasStock ? r2(gp + sc + t.other_income - t.opex) : null
      });
    }
  }
  // Last year's own file: its stock movement belongs to last year, and its closing balances should be where this
  // year's file opens. Where they differ (usual while last year's audit is open) the page says so.
  let year_join = null;
  {
    const pl = input.priorLedgers || [];
    const byCo = new Map();
    for (const l of pl) { if (!l || !l.company_name) continue; if (!byCo.has(l.company_name)) byCo.set(l.company_name, []); byCo.get(l.company_name).push(l); }
    let lastCo = null;
    for (const [co, rows] of byCo) {
      const fy = coFy.get(co); if (!fy) continue;
      if (!lastCo || fy > coFy.get(lastCo)) lastCo = co;
      const st = rows.filter((l) => (prior(l.name, co) || {}).bucket === 'stock' && l.closing_balance != null);
      const y = years.find((x) => x.from === fy);
      if (st.length && y && y.stock_change == null) {
        const c = st.reduce((a, l) => a + Math.abs(num(l.closing_balance)), 0), o = st.reduce((a, l) => a + Math.abs(num(l.opening_balance)), 0);
        const gp = y.gross_profit_pre_stock, ch = r2(c - o);
        Object.assign(y, { stock_change: ch, stock_opening: r2(o), stock_closing: r2(c), stock_estimated: false,
          gross_margin_pct_after_stock: pct(gp + ch, y.net_sales), net_profit_after_stock: r2(y.net_profit_pre_stock + ch) });
      }
    }
    if (lastCo && fyFromIso && coFy.get(lastCo) < fyFromIso) {
      const BSJ = ['debtor', 'creditor', 'bank', 'bank_od', 'cash', 'stock', 'balance_sheet', 'tax'];
      const cur = new Map();
      for (const l of ledgers) if (l && !l.history_only) cur.set(nameKey(l.name), l);
      const diffs = [];
      let checked = 0;
      for (const l of byCo.get(lastCo)) {
        if (!l || l.closing_balance == null || !BSJ.includes((prior(l.name, lastCo) || {}).bucket)) continue;
        const c = cur.get(nameKey(l.name)); if (!c) continue;
        const open = c.period_opening_balance != null ? c.period_opening_balance : c.opening_balance;
        if (open == null) continue;
        checked++;
        const d = num(open) - num(l.closing_balance);
        if (Math.abs(d) > Math.max(1, 0.001 * Math.abs(num(l.closing_balance)))) diffs.push({ ledger: l.name, last_year_closed: r2(Math.abs(num(l.closing_balance))), this_year_opens: r2(Math.abs(num(open))), difference: r2(Math.abs(d)) });
      }
      diffs.sort((a, b) => b.difference - a.difference);
      year_join = { last_year_file: lastCo, checked, differ: diffs.length, total: r2(diffs.reduce((a, x) => a + x.difference, 0)), top: diffs.slice(0, 8) };
      // Stock is the one that moves the margin: say what it would be on last year's closing figure.
      const ly = years.find((x) => x.from === coFy.get(lastCo));
      if (stock.available && stockKnown && ly && ly.stock_closing != null && Math.abs(ly.stock_closing - stock.opening) > Math.max(1000, 0.005 * stock.opening)) {
        const alt = stock.closing - ly.stock_closing;
        Object.assign(stock, { last_year_closing: ly.stock_closing, opening_differs: true });
        period.gross_margin_pct_after_stock_on_last_year_closing = pct(gross_pre_total + alt, tot.net_sales);
      }
    }
  }

  // ----- cost structure (where the money goes) -----
  const expenseByLedger = new Map();
  for (const [lk, mv] of ledgerMoveFy) {
    const name = display.get(lk) || lk;
    const b = cls(name).bucket;
    if (b === 'opex' || b === 'direct_expense' || b === 'purchases') {
      const cur = expenseByLedger.get(lk) || { ledger: name, bucket: b, amount: 0 };
      cur.amount += -mv; expenseByLedger.set(lk, cur);
    }
  }
  const cost_structure = [...expenseByLedger.values()]
    .map((x) => ({ ledger: x.ledger, bucket: x.bucket, amount: r2(x.amount), pct_of_net_sales: pct(x.amount, tot.net_sales) }))
    .filter((x) => x.amount > 0)
    .sort((a, b) => b.amount - a.amount).slice(0, 15);

  // ----- receivables / payables from bills -----
  let recv = 0, pay = 0, recvOverdue = 0, custAdvances = 0, vendorAdvances = 0;
  const recvBy = new Map();
  for (const b of bills) {
    const bal = Math.abs(num(b.closing_balance));
    // A customer's on-account money (or a vendor paid ahead) is not a bill anyone owes: counting it as a
    // payable made supplier days look like 5 when the suppliers simply aren't tracked bill by bill.
    if (b.advance) { if (b.direction === 'payable') custAdvances += bal; else vendorAdvances += bal; continue; }
    if (b.direction === 'payable') { pay += bal; continue; }
    recv += bal;
    const od = num(b.overdue_days);
    if (od > 0) recvOverdue += bal;
    const k = normParty(b.party_name) || '(no party)';
    const r = recvBy.get(k) || { party: b.party_name, outstanding: 0, overdue: 0, max_overdue_days: 0, bills: 0 };
    r.outstanding += bal; r.bills++;
    if (od > 0) r.overdue += bal;
    if (od > r.max_overdue_days) r.max_overdue_days = od;
    recvBy.set(k, r);
  }

  // A margin of 175,000% means the sales side is missing (vouchers failed to sync), not that the business is
  // brilliant. Show nothing rather than nonsense, and say why.
  let implausible = false;
  for (const k of ['gross_margin_pct_pre_stock', 'gross_margin_pct_after_stock', 'net_margin_pct_after_stock']) {
    if (period[k] != null && Math.abs(period[k]) > 500) { period[k] = null; implausible = true; }
  }
  // ----- working capital -----
  const sales90 = win.sales - win.returns;
  const cogs90 = win.purchases + win.direct_expense;
  const stockVal = stock.available ? (rolledStock ? stock.value_today : stock.closing) : null;
  // Receivables and payables carry the whole history; sales and purchases only what was synced. With less than
  // about three months of vouchers the ratios compare unlike things, so say nothing rather than 768 days.
  const spanDays = minD && maxD ? Math.round((maxD - minD) / DAY) + 1 : 0;
  const shortHistory = spanDays < 80;
  // Days to get paid: what customers owe (GST included) against what they were billed (GST included) in 90 days.
  const billed90 = win.billed > 0 ? win.billed : sales90;
  let dso = billed90 > 0 && !shortHistory ? r2((recv / billed90) * 90) : null;
  if (dso != null && dso > 1825) { dso = null; implausible = true; }
  // Supplier days only mean something when supplier bills are kept bill by bill in Tally. A supplier bought from
  // in the last month almost always still has an open bill; if most of last month's purchases are from
  // suppliers with no open bill at all, Tally isn't tracking them and "you pay in 5 days" would be invented.
  const payParties = new Set(bills.filter((b) => b.direction === 'payable' && !b.advance && Math.abs(num(b.closing_balance)) > 0).map((b) => nameKey(b.party_name)));
  const b30 = [...bought30.values()].reduce((x, y) => x + y, 0);
  const covered30 = [...bought30.entries()].filter(([k]) => payParties.has(k)).reduce((x, [, v]) => x + v, 0);
  const suppliersTracked = b30 <= 0 ? null : covered30 / b30 >= 0.4;
  const dpo = win.purchases > 0 && !shortHistory && suppliersTracked !== false ? r2((pay / win.purchases) * 90) : null;
  // A stock value from the end of an earlier period says nothing about how many days of stock are held now.
  const dio = stockVal != null && cogs90 > 0 && !shortHistory && (!stockStale || rolledStock) ? r2((stockVal / cogs90) * 90) : null;
  const working_capital = {
    receivables: r2(recv), receivables_overdue: r2(recvOverdue), payables: r2(pay),
    customer_advances: r2(custAdvances), vendor_advances: r2(vendorAdvances),
    suppliers_tracked_billwise: suppliersTracked,
    stock_value: stockVal, stock_as_at: rolledStock ? null : stock.as_at || null, stock_estimated: rolledStock, stock_tally_as_at: stock.as_at || null,
    billed_90d: r2(billed90),
    cash: cash ? cash.total : null,
    dso_days: dso, dpo_days: dpo, dio_days: dio,
    cash_conversion_days: dso != null && dio != null && dpo != null ? r2(dso + dio - dpo) : null,
    window_days: 90,
    note: 'DSO/DPO/DIO use the last 90 days of vouchers.'
  };

  // ----- gross margin proxy for party rows -----
  const coGm = period.gross_margin_pct_pre_stock;
  const carryPctOfSales = (dsoDays) => (dsoDays == null ? null : r2((dsoDays / 365) * creditRate * 100));

  // item-level economics
  // Kits and packs the business puts together itself are never purchased, so their cost lives in
  // Manufacturing Journals: one finished line worth exactly the components that went into it.
  const assembled = assemblyCosts(allVouchers);
  const itemListCost = new Map((input.itemMaster || []).filter((m) => m && m.item && num(m.purchase_rate) > 0).map((m) => [m.item, num(m.purchase_rate)]));
  // Zoho Books "sales only" items (a service, a catch-all "Goods" line) are never bought, so having no purchase cost
  // is expected: they're labelled as such and listed after the products, not flagged as a gap.
  const salesOnly = new Set((input.itemMaster || []).filter((m) => m && m.item && m.sales_only).map((m) => m.item));
  const itemRows = [];
  if (itemsAvailable) {
    for (const a of Object.values(items)) {
      if (!a.sold_qty && !a.sold_value && !a.purchased_qty && !a.purchased_value) continue;   // last year only
      const avg_price = a.sold_qty > 0 ? a.sold_value / a.sold_qty : null;
      const asm = assembled[a.item];
      const fromAssembly = !(a.cost_qty > 0) && asm && asm.qty > 0;
      // Zoho Books: an item never bought on a bill is costed at its item-list purchase rate, and says so.
      const listed = !(a.cost_qty > 0) && !fromAssembly ? itemListCost.get(a.item) : null;
      // Cost per unit is the average over everything synced (last year's purchases still say what an item costs).
      const avg_cost = a.cost_qty > 0 ? a.cost_value / a.cost_qty : fromAssembly ? asm.value / asm.qty : listed != null ? listed : null;
      const cogs = avg_cost != null ? a.sold_qty * avg_cost : null;
      const margin = cogs != null ? a.sold_value - cogs : null;
      const flags = [];
      if (fromAssembly) flags.push('cost_from_assembly');
      if (listed != null) flags.push('cost_from_item_master');
      if (a.sold_qty > 0 && avg_cost == null) flags.push(salesOnly.has(a.item) ? 'sales_only_item' : 'no_purchase_cost_in_period');
      if (avg_price != null && avg_cost != null && avg_price < avg_cost) flags.push('sold_below_cost');
      if (a.sold_qty > a.purchased_qty && avg_cost != null) flags.push('sold_more_than_bought_in_period');
      itemRows.push({
        item: a.item, unit: a.unit,
        sold_qty: r2(a.sold_qty), sold_value: r2(a.sold_value), avg_price: avg_price != null ? r2(avg_price) : null,
        purchased_qty: r2(a.purchased_qty), purchased_value: r2(a.purchased_value), avg_cost: avg_cost != null ? r2(avg_cost) : null,
        est_margin: margin != null ? r2(margin) : null, est_margin_pct: margin != null ? pct(margin, a.sold_value) : null,
        net_qty_movement: r2(a.purchased_qty - a.sold_qty), flags
      });
    }
    const last = (r) => (r.flags.includes('sales_only_item') ? 1 : 0);
    itemRows.sort((x, y) => last(x) - last(y) || y.sold_value - x.sold_value);
  }

  // margin bridge between the two latest complete months that have item sales
  let margin_bridge = null;
  if (itemsAvailable) {
    const mset = [...new Set(Object.values(itemMonth).map((x) => x.month))].filter((k) => k < currentMonth).sort();
    if (mset.length >= 2) {
      const m0 = mset[mset.length - 2], m1 = mset[mset.length - 1];
      const overallCost = {};
      for (const a of Object.values(items)) overallCost[a.item] = a.cost_qty > 0 ? a.cost_value / a.cost_qty : null;
      const at = (item, mk) => itemMonth[item + '|' + mk] || { sq: 0, sv: 0, pq: 0, pv: 0 };
      let price = 0, cost = 0, volume = 0, m0tot = 0, m1tot = 0, priced = 0;
      for (const item of Object.keys(items)) {
        const a0 = at(item, m0), a1 = at(item, m1);
        if (a0.sq <= 0 && a1.sq <= 0) continue;
        const c0 = a0.pq > 0 ? a0.pv / a0.pq : overallCost[item];
        const c1 = a1.pq > 0 ? a1.pv / a1.pq : overallCost[item];
        if (c0 == null || c1 == null) continue;
        const p0 = a0.sq > 0 ? a0.sv / a0.sq : (a1.sq > 0 ? a1.sv / a1.sq : 0);
        const p1 = a1.sq > 0 ? a1.sv / a1.sq : p0;
        const q0 = a0.sq, q1 = a1.sq;
        price += q1 * (p1 - p0); cost += -q1 * (c1 - c0); volume += (q1 - q0) * (p0 - c0);
        m0tot += q0 * (p0 - c0); m1tot += q1 * (p1 - c1);
        priced++;
      }
      // Zoho/Odoo: when no item sold in those months has a purchase cost (Zoho sales-only items, 30 Oct 2026) there is
      // no bridge, not one of all zeros ("Item margin moved ₹0 … selling price 0, purchase cost 0"). Tally unchanged.
      if (priced || fromTally) margin_bridge = { from_month: m0, to_month: m1, margin_from: r2(m0tot), margin_to: r2(m1tot), price_effect: r2(price), cost_effect: r2(cost), volume_mix_effect: r2(volume) };
    }
  }

  // customers table
  const customerRows = [];
  const keys = new Set([...customers.keys(), ...recvBy.keys()]);
  for (const k of keys) {
    const c = customers.get(k) || { party: (recvBy.get(k) || {}).party, sales: 0, returns: 0, sales_90d: 0, billed_90d: 0, vouchers: 0 };
    const r = recvBy.get(k) || { outstanding: 0, overdue: 0, max_overdue_days: 0 };
    const net = c.sales - c.returns;
    const b90 = c.billed_90d > 0 ? c.billed_90d : c.sales_90d;
    const dsoP = b90 > 0 ? r2((r.outstanding / b90) * 90) : null;
    const carry = carryPctOfSales(dsoP);
    const flags = [];
    if (r.outstanding > 0 && c.sales_90d <= 0) flags.push('owes_with_no_sales_in_90d');
    if (r.max_overdue_days > 90) flags.push('over_90_days');
    if (c.sales > 0 && c.returns / c.sales > 0.1) flags.push('high_returns');
    customerRows.push({
      party: c.party, gross_sales: r2(c.sales), returns: r2(c.returns), net_sales: r2(net),
      returns_pct: pct(c.returns, c.sales), sales_90d: r2(c.sales_90d), billed_90d: r2(c.billed_90d || 0),
      outstanding: r2(r.outstanding), overdue: r2(r.overdue), max_overdue_days: r.max_overdue_days,
      dso_days: dsoP, credit_cost_pct_of_sales: carry,
      margin_basis: 'company_average_pre_stock',
      est_margin_pct: coGm,
      est_margin_after_credit_pct: coGm != null && carry != null ? r2(coGm - carry) : null,
      flags
    });
  }
  customerRows.sort((a, b) => b.net_sales - a.net_sales);
  const customerTop = customerRows.slice(0, 50);
  const annualCarry = r2(recv * creditRate);

  // ----- leaks -----
  const sumMonths = (f) => pnl.reduce((s, r) => s + f(r), 0);
  const discounts = monthKeys.filter(inFyMonth).reduce((s, k) => s + months[k].discounts, 0);
  const freight = monthKeys.filter(inFyMonth).reduce((s, k) => s + months[k].freight, 0);
  const leaks = {
    returns: { value: r2(tot.returns), pct_of_gross_sales: pct(tot.returns, tot.gross_sales) },
    discounts_booked: { value: r2(discounts), pct_of_net_sales: pct(discounts, tot.net_sales) },
    freight_and_carriage: { value: r2(freight), pct_of_net_sales: pct(freight, tot.net_sales) },
    cancelled_vouchers: { count: cancelled.length, value: r2(cancelled.reduce((s, v) => s + Math.abs(num(v.amount)), 0)) },
    overdue_receivables: { value: r2(recvOverdue), pct_of_receivables: pct(recvOverdue, recv) },
    carrying_cost_of_receivables_annual: { value: annualCarry, rate_assumed: creditRate },
    items_sold_below_cost: itemRows.filter((i) => i.flags.includes('sold_below_cost')).map((i) => ({ item: i.item, avg_price: i.avg_price, avg_cost: i.avg_cost, sold_qty: i.sold_qty })).slice(0, 15),
    items_without_cost: itemRows.filter((i) => i.flags.includes('no_purchase_cost_in_period')).map((i) => ({ item: i.item, sold_value: i.sold_value })).slice(0, 15)
  };

  // ----- GST estimate from booked tax ledgers -----
  const gst = pnl.length ? monthKeys.map((k) => ({
    month: k, output_tax: r2(months[k].tax_out), input_tax: r2(months[k].tax_in), net_payable_estimate: r2(months[k].tax_out - months[k].tax_in), tds_tcs_net: r2(months[k].tds_tcs)
  })) : [];

  // ----- data quality + questions -----
  const questions = [];
  const unclassified = [];
  const guessed = [];
  for (const l of ledgers) {
    const c = cls(l.name);
    const act = ledgerActivity.get(nameKey(l.name));
    if (!act) continue;
    if (c.confidence === 'unknown') {
      unclassified.push({ ledger: l.name, parent: l.parent || null, vouchers: act.n, volume: r2(act.abs) });
    } else if (c.confidence === 'guessed') {
      guessed.push({ ledger: l.name, parent: l.parent || null, guessed_as: c.bucket, vouchers: act.n, volume: r2(act.abs) });
    }
  }
  const known = new Set(ledgers.map((l) => nameKey(l.name)));
  for (const [lk, act] of ledgerActivity) {
    if (!known.has(lk) && nonParty.has(lk)) unclassified.push({ ledger: display.get(lk) || lk, parent: null, vouchers: act.n, volume: r2(act.abs), not_in_ledger_list: true });
  }
  unclassified.sort((a, b) => b.volume - a.volume);
  guessed.sort((a, b) => b.volume - a.volume);
  for (const u of unclassified.slice(0, 10)) questions.push({ kind: 'classify_ledger', ledger: u.ledger, suggested: null, why: `Has ${u.vouchers} voucher lines (₹${Math.round(u.volume).toLocaleString('en-IN')}) but sits under “${u.parent || 'no group'}”, which I can't place in the P&L.` });
  for (const g of guessed.slice(0, 10)) questions.push({ kind: 'classify_ledger', ledger: g.ledger, suggested: g.guessed_as, why: `Group “${g.parent || 'none'}” is custom. I guessed ${g.guessed_as.replace('_', ' ')}. Confirm so the margin is right.` });
  if (!stock.available) questions.push({ kind: 'stock_missing', why: stock.reason === 'balance_not_returned' ? 'Tally sent the Stock-in-hand ledger but no balance for it (it often leaves balance-sheet ledgers empty), so gross margin is before stock movement. If you hold inventory, margin is overstated or understated by the change in stock.' : 'No stock balance is available, so gross margin is before stock movement. If you hold inventory, margin is overstated or understated by the change in stock.' });

  // tie-out: does the vouchers' movement on a P&L ledger match Tally's own opening→closing?
  // When the period of Tally's balances was worked out, the entries of that same period are what must match.
  const tie = B ? B.tie.filter((t) => PL_BUCKETS.includes(cls(t.ledger).bucket) && (t.vouchers_movement >= 1 || t.tally_movement >= 1)) : [];
  for (const l of B ? [] : ledgers) {
    const b = cls(l.name).bucket;
    if (!PL_BUCKETS.includes(b)) continue;
    if (!ledgerMove.has(nameKey(l.name))) continue;
    if (l.closing_balance == null) continue;
    const mv = Math.abs(ledgerMove.get(nameKey(l.name)));
    const d1 = Math.abs(num(l.closing_balance) - num(l.opening_balance));
    const d2 = Math.abs(num(l.closing_balance) + num(l.opening_balance));
    const tol = Math.max(1, 0.005 * Math.max(mv, d1));
    tie.push({ ledger: l.name, vouchers_movement: r2(mv), tally_movement: r2(d1), ok: Math.abs(mv - d1) <= tol || Math.abs(mv - d2) <= tol });
  }
  tie.sort((a, b) => b.vouchers_movement - a.vouchers_movement);
  const tieTop = tie.slice(0, 12);
  const tieBad = tieTop.filter((t) => !t.ok);
  for (const t of tieBad.slice(0, 3)) questions.push({ kind: 'tie_out_mismatch', ledger: t.ledger, why: `Vouchers add up to ₹${Math.round(t.vouchers_movement).toLocaleString('en-IN')} on “${t.ledger}” but Tally's own balance moved ₹${Math.round(t.tally_movement).toLocaleString('en-IN')}. Some vouchers may be missing from the synced range. Vouchers deleted or edited in Tally are not removed from Margyn\'s copy, which is the usual cause.` });
  for (const i of itemRows.filter((x) => x.flags.includes('no_purchase_cost_in_period')).slice(0, 5)) questions.push({ kind: 'item_no_cost', item: i.item, why: `“${i.item}” sold ₹${Math.round(i.sold_value).toLocaleString('en-IN')} but has no purchase in the period, so its margin can't be computed.` });

  // last sync outcome per kind (agent phases 2 and 3 soft-fail, so this matters)
  const lastRun = {};
  for (const r of syncRuns) {
    if (!r || !r.kind || r.kind === 'pair') continue;
    const t = Date.parse(r.started_at || r.finished_at || '') || 0;
    if (!lastRun[r.kind] || t > lastRun[r.kind]._t) lastRun[r.kind] = { kind: r.kind, status: r.status, error: r.error_message || null, at: r.started_at || r.finished_at || null, received: r.rows_received != null ? r.rows_received : null, _t: t };
  }
  const syncHealth = Object.values(lastRun).map(({ _t, ...x }) => x);
  const failedKinds = syncHealth.filter((x) => x.status === 'error');

  const reasons = [];
  const longDay = (iso) => { const [y, m, d] = String(iso).split('-'); return `${+d} ${MON[+m - 1]} ${y}`; };
  // Connector plumbing (how Tally's export behaved) is for Margyn's team, not the owner's screen (2026-10-04).
  const internal = [];
  let level = 'medium';
  for (const f of failedKinds) reasons.push(`The last ${f.kind} sync from Tally failed${f.error ? ' (' + String(f.error).slice(0, 120) + ')' : ''}, so ${f.kind} may be behind.`);
  if (edition === 'educational') reasons.push('This Tally is in Educational mode, which limits voucher dates. Figures may not reflect a live business.');
  const excludedCount = Object.values(excludedTypes).reduce((a, b) => a + b, 0);
  if (balance_sign.assumed && !hint && ledgers.length) internal.push('The sign convention of Tally balances could not be confirmed from your data, so cash and stock use the documented default.');
  if (bsLedgers.length && bsMissing) internal.push(`Tally returned no balance for ${bsMissing} of ${bsLedgers.length} balance-sheet ledgers.`);
  if (!vouchers.length) { level = 'low'; reasons.push('No vouchers synced yet.'); }
  for (const r of pnl.filter((x) => x.costs_incomplete)) {
    reasons.push(`Running costs in ${r.month} (₹${Math.round(r.opex).toLocaleString('en-IN')}) are far below a usual month (about ₹${Math.round(r.typical_opex).toLocaleString('en-IN')}), so some expenses may not be booked yet. That month's profit will drop when they are.`);
  }
  if (calibrated.inverted) internal.push('Tally\'s bill signs ran the other way round for this company, so receivables and payables were swapped to match how your customers and vendors appear on vouchers.');
  // Completeness against Tally's OWN voucher count per month (agent 0.2.0+ reports it). This is the
  // proof the figures are whole: if every month matches, nothing was dropped between Tally and Margyn.
  const dm = diagnostics && diagnostics.vouchers && diagnostics.vouchers.months && typeof diagnostics.vouchers.months === 'object' ? diagnostics.vouchers.months : null;
  let completeness = null;
  if (dm) {
    const ks = Object.keys(dm).filter((k) => dm[k] && dm[k].tally != null).sort();
    const short = ks.filter((k) => dm[k].complete === false);
    const tallyTotal = ks.reduce((a, k) => a + (+dm[k].tally || 0), 0);
    const syncedTotal = ks.reduce((a, k) => a + (+dm[k].synced || 0), 0);
    completeness = { months: ks.length, tally_vouchers: tallyTotal, synced_vouchers: syncedTotal, short_months: short, strategy: diagnostics.vouchers.strategy || null };
    if (short.length) { level = 'low'; reasons.push(`Tally holds more vouchers than arrived in ${short.join(', ')} (${syncedTotal} of ${tallyTotal}). Margyn kept everything it has and will retry on the next sync.`); }
    const shown = ks.filter((k) => k <= currentMonth);
    if (!short.length && shown.length) reasons.push(`Every month from ${shown[0]} to ${shown[shown.length - 1]} matches Tally's own voucher count (${tallyTotal.toLocaleString('en-IN')} vouchers).`);
  }
  const agentOld = !diagnostics || !diagnostics.agent_version;
  // The agent reads one financial year, chosen from what Tally reports as its last voucher date. When Tally
  // reports a date in an earlier year (its screen left on last year), the agent reads that year and this
  // year's new entries stop arriving. The figures can't show what never arrived, so say it first.
  const agentPeriod = diagnostics && diagnostics.vouchers && diagnostics.vouchers.period && diagnostics.vouchers.period.to ? diagnostics.vouchers.period : null;
  const todayIso = dayIso(todayIstMs(now));
  const readingPastYear = !!(agentPeriod && String(agentPeriod.to).slice(0, 10) < todayIso && maxD && dayIso(maxD.getTime()) > String(agentPeriod.to).slice(0, 10));
  if (readingPastYear) {
    reasons.unshift(`Tally is sending Margyn last year's entries at the moment (${longDay(String(agentPeriod.from).slice(0, 10))} to ${longDay(String(agentPeriod.to).slice(0, 10))}). Entries made after ${longDay(dayIso(todayIstMs(dataEnd)))} may not have arrived yet.`);
    internal.push(`Agent period ${agentPeriod.from} to ${agentPeriod.to} (source ${agentPeriod.source || '?'}) does not include today: new current-year vouchers are not syncing. Needs the agent's period fix (voucherSync.choosePeriod).`);
  }
  if (shortHistory && vouchers.length) reasons.push(`Only ${spanDays} days of vouchers are synced (${period.from} to ${period.to}), so days-to-pay and other ratios are hidden. ` +
    (agentOld ? 'The installed Margyn Tally agent reads only the current day from Tally; installing the latest agent sends the full financial year.' : 'The agent is fetching the rest of the year; this clears after the next sync.'));
  if (impliedVouchers) reasons.push(`${impliedVouchers} sales or purchase vouchers came without their Sales/Purchase ledger line (item invoices). Their amounts are the invoice total less tax. Updating the Margyn Tally agent sends the exact ledgers.`);
  if (implausible) { level = 'low'; reasons.push('Sales look far too small next to costs and receivables, so margin and days-to-pay are hidden. The voucher sync is probably incomplete.'); }
  // Tally only: there a skipped invoice number can mean a voucher that never synced. Zoho Books and Odoo send every
  // invoice through their API (void ones included), and their numbers needn't follow the date, so a gap there is
  // never a missing invoice (MARGYN DEMO: INV-00001 to 01000 all present, yet 322 "missing", 30 Oct 2026).
  let gaps = null;
  if (fromTally) { try { gaps = invoiceGaps(allVouchers, todayIstMs(now)); } catch (e) { gaps = null; } }
  if (gaps && gaps.short_months.length) {
    level = 'low';
    const n = gaps.short_months.reduce((t, k) => t + gaps.months[k].missing, 0);
    const worst = gaps.series.filter((x) => x.longest_gap).sort((a, b) => b.longest_gap.n - a.longest_gap.n)[0];
    reasons.unshift(`About ${n.toLocaleString('en-IN')} sales invoices are missing from ${gaps.short_months.map(monthLabel).join(', ')}: the invoice numbers skip` +
      (worst ? ` (for example ${worst.longest_gap.n} numbers ${worst.longest_gap.after ? 'after ' + worst.longest_gap.after : 'before ' + worst.longest_gap.before} in “${worst.series}”)` : '') +
      `. Sales and everything worked out from them are understated for ${gaps.short_months.length > 1 ? 'those months' : 'that month'}.`);
  }
  // Cash, bank, overdraft and loan ledgers against their own entries over the period Tally's balances cover.
  let cashTie = [];
  if (B) {
    const guardNames = new Set(ledgers.filter((l) => l && !l.history_only && guardLedger(l)).map((l) => nameKey(l.name)));
    cashTie = B.tie.filter((t) => guardNames.has(nameKey(t.ledger)));
  }
  const cashTieBad = cashTie.filter((t) => !t.ok).sort((a, b) => Math.abs(b.vouchers_movement - b.tally_movement) - Math.abs(a.vouchers_movement - a.tally_movement));
  if (cashTieBad.length) reasons.push(`${cashTieBad.length} cash, bank or loan ledger(s) don't match their entries (largest: ${cashTieBad[0].ledger}, entries ₹${Math.round(cashTieBad[0].vouchers_movement).toLocaleString('en-IN')} against Tally's ₹${Math.round(cashTieBad[0].tally_movement).toLocaleString('en-IN')}).`);
  if (year_join && year_join.differ) reasons.push(`This year's Tally file doesn't open where last year's closed for ${year_join.differ} of ${year_join.checked} ledgers (₹${Math.round(year_join.total).toLocaleString('en-IN')} in all; largest ${year_join.top[0].ledger}). That is usual until last year's books are finalised and the opening balances are updated.`);
  if (stock.opening_differs) reasons.push(`Stock opens this year at ₹${Math.round(stock.opening).toLocaleString('en-IN')} but closed last year at ₹${Math.round(stock.last_year_closing).toLocaleString('en-IN')}. Gross margin after stock is ${p1(period.gross_margin_pct_after_stock)}% on this year's opening figure and ${p1(period.gross_margin_pct_after_stock_on_last_year_closing)}% on last year's closing figure.`);
  const setAside = today.set_aside || [];
  if (setAside.length) reasons.push(`${setAside.length} entr${setAside.length === 1 ? 'y is' : 'ies are'} set aside because Tally's own balances show ${setAside.length === 1 ? 'it was' : 'they were'} deleted after Margyn read ${setAside.length === 1 ? 'it' : 'them'} (${setAside.slice(0, 3).map((x) => `${x.type || 'entry'} ${x.number || ''} of ${x.date ? longDay(x.date) : '?'}, ₹${Math.round(x.amount).toLocaleString('en-IN')}`).join('; ')}${setAside.length > 3 ? '; …' : ''}).`);
  const renamedL = today.renamed || [];
  if (renamedL.length) reasons.push(`${renamedL.length} ledger${renamedL.length === 1 ? ' was' : 's were'} renamed in Tally after Margyn read ${renamedL.length === 1 ? 'its' : 'their'} entries (${renamedL.slice(0, 3).map((x) => '“' + x.from + '” is now “' + x.to + '”').join('; ')}). Those entries count under the new name, as Tally's balances show.`);
  if (unclassified.length) reasons.push(`${unclassified.length} ledger(s) with activity are unclassified.`);
  if (guessed.length) reasons.push(`${guessed.length} ledger(s) classified by guess, not by Tally group.`);
  if (tieBad.length) reasons.push(`${tieBad.length} of ${tieTop.length} largest P&L ledgers don't tie to Tally's own balance.`);
  if (!stock.available) reasons.push('No stock balance: margin is before stock movement.');
  if (B && B.rolled_forward) {
    if (B.cash_held) reasons.push(`Tally's balances stop at ${longDay(B.to)}. Entries since then are incomplete, so cash, bank and loan balances are shown as Tally last gave them (${longDay(B.to)}); customer and supplier balances are carried forward to today.`);
    else reasons.push(`Tally's balances stop at ${longDay(B.to)}, so Margyn carried cash, bank, loans, customers and suppliers forward to today from the ${B.carried_vouchers.toLocaleString('en-IN')} entries made since.`);
    if (rolledStock) reasons.push(`Stock today (₹${Math.round(stock.value_today).toLocaleString('en-IN')}) is Tally's value at ${longDay(B.to)} plus what was bought, made and sold since, worked out item by item. The same sum for the period before came within ${roll.backtest.error_pct_of_stock}% of Tally's own figure.`);
    else if (stock.available) reasons.push(`Tally's stock value is as at ${longDay(B.to)}, so this year's margin is before stock movement.`);
    if (roll) internal.push(`Stock roll: ${roll.ok ? 'published' : 'held back (' + roll.why + ')'}; backtest ${JSON.stringify(roll.backtest || null)}; journals ${roll.journals_used ? 'used' : 'not used'} (signs ${JSON.stringify(roll.sign_check || null)}); items without cost ${JSON.stringify(roll.items_without_cost || null)}.`);
  }
  if (B) internal.push(`Tally's balances cover ${B.from} to ${B.to}: ${B.tied} of ${B.tested} ledgers with entries tie to that period (signs ${B.sign}).` + (B.rolled_forward ? ` Carried forward through ${B.carried_vouchers} vouchers.` : ''));
  if (years.length > 1) reasons.push(`Totals are for ${years[years.length - 1].fy} (from ${longDay(period.from)}). Earlier years are shown separately.`);
  {
    const counted = completeness ? Object.keys(dm).filter((k) => dm[k] && dm[k].tally != null) : [];
    const unchecked = counted.length ? monthKeys.filter((k) => k <= currentMonth && !counted.includes(k)) : [];
    if (unchecked.length) internal.push(`Tally's own voucher count has not been checked for ${unchecked[0]} to ${unchecked[unchecked.length - 1]} (its count follows the period on the Tally screen).`);
  }
  if (tieBad.length && agentOld) reasons.push('Vouchers deleted or edited in Tally stay in Margyn until the latest Margyn Tally agent is installed (it removes them automatically), which is the usual reason ledgers stop tying out.');
  if (!itemsAvailable) reasons.push('Stock lines not synced yet, so item-level margin is unavailable (agent update pending).');
  reasons.push('Single source (Tally). Not yet corroborated by bank or GST.');
  if (vouchers.length && !(gaps && gaps.short_months.length) && !unclassified.length && !guessed.length && !tieBad.length && !failedKinds.length && !(completeness && completeness.short_months.length) && stock.available && tie.length >= 3 && tieTop.every((t) => t.ok)) level = 'high-for-a-single-source';
  else if (unclassified.length > 3 || tieBad.length > 2 || !vouchers.length || failedKinds.some((f) => f.kind === 'vouchers') || (gaps && gaps.short_months.length)) level = 'low';
  // Profit lines can all tie while a bank ledger doesn't: that is not "high".
  if (cashTieBad.length && level === 'high-for-a-single-source') level = 'medium';

  const quality = {
    confidence: level,
    reasons, internal,
    coverage: { from: period.from, to: period.to, vouchers: live.length, cancelled: cancelled.length, months: monthKeys.length },
    tally_completeness: completeness,
    set_aside_deleted: setAside,
    renamed_in_tally: today.renamed || [],
    invoice_numbers: gaps ? { missing: gaps.missing, short_months: gaps.short_months, months: gaps.months, series: gaps.series } : null,
    agent_reading_past_year: readingPastYear ? { from: agentPeriod.from, to: agentPeriod.to } : null,
    unclassified_ledgers: unclassified.slice(0, 20),
    guessed_ledgers: guessed.slice(0, 20),
    tie_out: tieTop,
    cash_tie_out: cashTie.slice().sort((a, b) => b.vouchers_movement - a.vouchers_movement).slice(0, 12),
    balances_period: B ? { from: B.from, to: B.to, tied: B.tied, tested: B.tested, rolled_forward: B.rolled_forward, carried_vouchers: B.carried_vouchers, entries_incomplete: !!B.entries_incomplete, cash_held: !!B.cash_held } : null,
    balance_sign,
    balance_sheet_balances: { missing: bsMissing, total: bsLedgers.length },
    excluded_non_accounting_vouchers: { count: excludedCount, by_type: excludedTypes },
    sync: syncHealth,
    sales_vouchers_without_party: salesNoParty,
    sales_vouchers_without_items: itemsAvailable ? Math.max(0, salesVouchersTotal - salesVouchersWithItems) : null,
    current_month_provisional: currentMonth
  };

  // ----- deterministic headlines (the model only narrates these) -----
  const headlines = [];
  // A month whose running costs aren't booked yet would read as a jump in margin, so compare only complete months.
  const closed = pnl.filter((r) => !r.provisional && !r.partial_start && !r.costs_incomplete && r.net_sales > 0);
  // Only a recent month is news (its costs may still be booked); one from a year ago is old history, not an alert
  // ("Nov 2025 looks unfinished" on a Zoho book in Oct 2026). Named after the books system it came from.
  const recentFrom = (() => { const [y, m] = String(currentMonth).split('-').map(Number); return new Date(Date.UTC(y, m - 1 - 3, 1)).toISOString().slice(0, 7); })();
  const unbooked = pnl.filter((r) => r.costs_incomplete && r.month >= recentFrom).slice(-1)[0];
  const bookName = ({ tally: 'Tally', zoho: 'Zoho Books', odoo: 'Odoo' })[input.source || 'tally'] || 'your books';
  if (unbooked) headlines.push(`${monthLabel(unbooked.month)} looks unfinished in ${bookName}: running costs are ₹${Math.round(unbooked.opex).toLocaleString('en-IN')} against a usual ₹${Math.round(unbooked.typical_opex).toLocaleString('en-IN')}, so its profit will fall once salaries and other costs are booked.`);
  if (closed.length >= 2) {
    const a = closed[closed.length - 2], b = closed[closed.length - 1];
    if (a.gross_margin_pct_pre_stock != null && b.gross_margin_pct_pre_stock != null) {
      const d = p1(b.gross_margin_pct_pre_stock - a.gross_margin_pct_pre_stock);
      headlines.push(`Gross margin (before stock movement) was ${p1(b.gross_margin_pct_pre_stock)}% in ${monthLabel(b.month)}, ${d >= 0 ? 'up' : 'down'} ${Math.abs(d)} points from ${p1(a.gross_margin_pct_pre_stock)}% in ${monthLabel(a.month)}.`);
    }
    const sd = pct(b.net_sales - a.net_sales, a.net_sales);
    if (sd != null) headlines.push(`Net sales ${b.net_sales >= a.net_sales ? 'rose' : 'fell'} ${p1(Math.abs(sd))}% from ${monthLabel(a.month)} to ${monthLabel(b.month)}.`);
  }
  if (period.gross_margin_pct_after_stock != null) headlines.push(`Gross margin for ${years.length > 1 ? 'this financial year' : 'the whole period'}, after stock movement, is ${p1(period.gross_margin_pct_after_stock)}% (indicative).`);
  if (leaks.returns.pct_of_gross_sales > 2) headlines.push(`Returns and credit notes are ${p1(leaks.returns.pct_of_gross_sales)}% of gross sales.`);
  if (dso != null) headlines.push(`Customers take about ${Math.round(dso)} days to pay on the last 90 days of sales. Carrying ₹${Math.round(recv).toLocaleString('en-IN')} owed to you at ${Math.round(creditRate * 100)}% costs about ₹${Math.round(annualCarry).toLocaleString('en-IN')} a year.`);
  if (margin_bridge) headlines.push(bridgeLine(margin_bridge, monthLabel));
  // Items sold below cost are reported once, with the loss, in "what else your books say" (booksEngine insights):
  // this list is capped at 15 and counted likely unit mix-ups, so the two counts disagreed (15 vs 13).

  // Sales and purchases by item, month by month, this financial year: Zoho's "Sales by Item" / "Purchases by Item"
  // layout. Returns and credit notes come off sales, debit notes / vendor credits off purchases, as Zoho nets them.
  // Values before tax, base currency (the same lines as the Margin item table).
  const ibmFrom = fyFrom == null ? null : monthKey(new Date(fyFrom));
  const itemsByMonth = itemsAvailable ? Object.values(itemMonth)
    .filter((m) => (!ibmFrom || m.month >= ibmFrom) && (m.sq || m.sv || m.pq || m.pv))
    .map((m) => ({ item: m.item, unit: (items[m.item] || {}).unit || null, month: m.month, sold_qty: r2(m.sq), sold_value: r2(m.sv), bought_qty: r2(m.pq), bought_value: r2(m.pv) }))
    .sort((x, y) => x.month.localeCompare(y.month) || String(x.item).localeCompare(String(y.item)))
    .slice(0, 5000) : [];

  return {
    provenance: 'signal',
    basis: `${fromTally ? 'Tally ledgers, vouchers and bills' : (SOURCE_NAMES[input.source] || 'Your books') + ' invoices, bills and accounts'}. One source; not yet corroborated by bank or GST. Sales figures exclude GST.`,
    as_of: asOf.toISOString(),
    items_available: itemsAvailable,
    period, years, year_join, pnl, stock, cash, cost_structure,
    working_capital, customers: customerTop, cash_history,
    // Entries already in Tally for a later date (EMIs, post-dated cheques): not in today's figures.
    entered_ahead: today.future.length ? {
      count: today.future.length,
      first: today.future.map((v) => v.date).sort()[0], last: today.future.map((v) => v.date).sort().slice(-1)[0],
      items: today.future.slice().sort((x, y) => String(x.date).localeCompare(String(y.date))).slice(0, 24)
        .map((v) => ({ date: v.date, type: v.voucher_type, number: v.voucher_number || null, party: v.party_name || null, amount: r2(Math.abs(num(v.amount))), narration: v.narration ? String(v.narration).slice(0, 80) : null })),
      // Whether Tally's balances already left them out (asOfToday's tie-out guard): 'kept' = not backed out again.
      guard: { decision: today.guard.decision, checked: today.guard.checked, with_future: today.guard.with_future || 0, to_today: today.guard.to_today || 0 }
    } : null,
    items: itemRows.slice(0, 100), margin_bridge, items_by_month: itemsByMonth,
    leaks, gst_estimate: gst, quality, questions, headlines,
    assumptions: { credit_rate_annual: creditRate, margin_window: 'period', dso_window_days: 90 }
  };
}

/**
 * What customers owe, once their bills are lined up with their ledger balances (billTieOut.js): the same
 * figure the Receivables page shows. Days to get paid, the cost of waiting and each customer's row used to
 * stay on Tally's raw bill list (Care Hygiene: ₹9.95 Cr and 122 days beside a card saying ₹5.66 Cr).
 * `tiedBills` are the receivable bills after the tie. Changes `out` in place.
 */
function applyTiedReceivables(out, tiedBills) {
  const wc = out.working_capital || {}, rate = (out.assumptions || {}).credit_rate_annual || 0.12;
  const by = new Map();
  let recv = 0, overdue = 0;
  for (const b of tiedBills || []) {
    if (!b || b.direction === 'payable' || b.advance) continue;
    const bal = Math.abs(num(b.closing_balance)), od = num(b.overdue_days);
    recv += bal; if (od > 0) overdue += bal;
    const k = normParty(b.party_name) || '(no party)';
    const r = by.get(k) || { party: b.party_name, outstanding: 0, overdue: 0, max_overdue_days: 0 };
    r.outstanding += bal; if (od > 0) r.overdue += bal; if (od > r.max_overdue_days) r.max_overdue_days = od;
    by.set(k, r);
  }
  const hadDso = wc.dso_days != null;
  if (hadDso && wc.billed_90d > 0) {
    wc.dso_days = r2((recv / wc.billed_90d) * 90);
    wc.cash_conversion_days = wc.dio_days != null && wc.dpo_days != null ? r2(wc.dso_days + wc.dio_days - wc.dpo_days) : null;
  }
  const carry = r2(recv * rate);
  if (out.leaks) {
    out.leaks.overdue_receivables = { value: r2(overdue), pct_of_receivables: pct(overdue, recv) };
    out.leaks.carrying_cost_of_receivables_annual = { value: carry, rate_assumed: rate };
  }
  const seen = new Set();
  for (const c of out.customers || []) {
    const k = normParty(c.party) || '(no party)';
    seen.add(k);
    const r = by.get(k) || { outstanding: 0, overdue: 0, max_overdue_days: 0 };
    const b90 = c.billed_90d > 0 ? c.billed_90d : c.sales_90d;
    c.outstanding = r2(r.outstanding); c.overdue = r2(r.overdue); c.max_overdue_days = r.max_overdue_days;
    c.dso_days = b90 > 0 ? r2((r.outstanding / b90) * 90) : null;
    c.credit_cost_pct_of_sales = c.dso_days == null ? null : r2((c.dso_days / 365) * rate * 100);
    c.est_margin_after_credit_pct = c.est_margin_pct != null && c.credit_cost_pct_of_sales != null ? r2(c.est_margin_pct - c.credit_cost_pct_of_sales) : null;
    c.flags = (c.flags || []).filter((f) => f !== 'owes_with_no_sales_in_90d' && f !== 'over_90_days');
    if (r.outstanding > 0 && !(c.sales_90d > 0)) c.flags.push('owes_with_no_sales_in_90d');
    if (r.max_overdue_days > 90) c.flags.push('over_90_days');
  }
  if (Array.isArray(out.headlines)) {
    const i = out.headlines.findIndex((h) => /^Customers take about \d+ days to pay/.test(h));
    const line = wc.dso_days != null ? `Customers take about ${Math.round(wc.dso_days)} days to pay on the last 90 days of sales. Carrying ₹${Math.round(recv).toLocaleString('en-IN')} owed to you at ${Math.round(rate * 100)}% costs about ₹${Math.round(carry).toLocaleString('en-IN')} a year.` : null;
    if (i >= 0) { if (line) out.headlines[i] = line; else out.headlines.splice(i, 1); }
  }
  return { receivables: r2(recv), overdue: r2(overdue) };
}

/**
 * Stock carried forward from Tally's last valuation (2026-10-11).
 *
 * Tally values stock for the period on its screen; nothing in the ledger entries moves that figure, so when the
 * screen sits on last year the stock value is last year-end's. But every sale, purchase, credit and debit note,
 * stock journal and manufacturing journal carries its item lines, so the QUANTITY of each item that came in and
 * went out since then is known exactly. Stock today = Tally's value then + (net quantity change of each item x
 * what a unit of it costs). Per item and net, so a small error in a unit cost touches only the change in that
 * item's stock, not the whole year's purchases.
 *
 * It grades itself before it is believed: the same sum over the period Tally's two stock values span must
 * reproduce Tally's own change (opening to closing). `ok` only when it lands within 10% of the closing stock.
 * What it cannot know: each item's opening quantity and Tally's valuation method per item (it assumes
 * average cost), and free quantities (the agent sends billed quantity). The backtest measures all of that.
 *
 * Direction of a line: sales and debit notes take stock out, purchases and credit notes bring it in; journals
 * go by the sign of the line's amount (Tally: negative = inward), used only when that sign agrees with the
 * trade vouchers on these very books.
 */
function stockRoll(vouchers, win, todayMs, tallyOpening, tallyClosing) {
  const out = { ok: false, why: null, from: win.from, to: win.to };
  const fromMs = Date.parse(win.from + 'T00:00:00Z'), toMs = Date.parse(win.to + 'T00:00:00Z');
  const items = new Map();   // nameKey -> { name, inWin, after, buyQty, buyVal, winBuyQty, winBuyVal }
  const I = (name) => { const k = nameKey(name); let x = items.get(k); if (!x) { x = { name, inWin: 0, after: 0, buyQty: 0, buyVal: 0, winBuyQty: 0, winBuyVal: 0 }; items.set(k, x); } return x; };
  let first = null, lines = 0, both = 0, agree = 0;
  const journal = [];
  for (const [v, dt] of countedOnceAll(vouchers)) {
    if (!Array.isArray(v.items) || !v.items.length) continue;
    const t = dt.getTime();
    if (t > todayMs) continue;
    if (first == null || t < first) first = t;
    const ty = v.voucher_base || v.voucher_type || '';
    const typeDir = isSalesType(ty) ? -1 : isCreditNote(ty) ? 1 : isPurchaseType(ty) ? 1 : isDebitNote(ty) ? -1 : 0;
    for (const it of v.items) {
      const qty = it && it.item ? Math.abs(num(it.qty)) : 0;
      if (!qty) continue;
      lines++;
      const amt = num(it.amount), signDir = amt < 0 ? 1 : amt > 0 ? -1 : 0;
      if (typeDir && signDir) { both++; if (typeDir === signDir) agree++; }
      if (!typeDir) { journal.push([it, t, signDir, qty]); continue; }
      const x = I(it.item), val = it.abs_amount != null ? num(it.abs_amount) : Math.abs(amt);
      if (t >= fromMs && t <= toMs) x.inWin += typeDir * qty; else if (t > toMs) x.after += typeDir * qty;
      if (isPurchaseType(ty) || isDebitNote(ty)) {
        x.buyQty += typeDir * qty; x.buyVal += typeDir * val;
        if (t >= fromMs && t <= toMs) { x.winBuyQty += typeDir * qty; x.winBuyVal += typeDir * val; }
      }
    }
  }
  // Journals (kits made, stock moved or written off) count only when the amount's sign is a proven guide here.
  const signsProven = both >= 20 && agree / both >= 0.95;
  let journalLines = 0, journalUnsigned = 0;
  if (signsProven) for (const [it, t, d, qty] of journal) {
    if (!d) { journalUnsigned++; continue; }
    journalLines++;
    const x = I(it.item);
    if (t >= fromMs && t <= toMs) x.inWin += d * qty; else if (t > toMs) x.after += d * qty;
  }
  const made = assemblyCosts(vouchers);
  const costOf = (x, inWindow) => {
    if (inWindow && x.winBuyQty > 0 && x.winBuyVal > 0) return x.winBuyVal / x.winBuyQty;
    if (x.buyQty > 0 && x.buyVal > 0) return x.buyVal / x.buyQty;
    const k = made[x.name];
    return k && k.qty > 0 && k.value > 0 ? k.value / k.qty : null;
  };
  let predicted = 0, since = 0, unvaluedWin = 0, unvaluedAfter = 0;
  for (const x of items.values()) {
    const cw = costOf(x, true), ca = costOf(x, false);
    if (x.inWin) { if (cw != null) predicted += x.inWin * cw; else unvaluedWin++; }
    if (x.after) { if (ca != null) since += x.after * ca; else unvaluedAfter++; }
  }
  const actual = tallyClosing - tallyOpening;
  Object.assign(out, {
    lines, journal_lines: journalLines, journal_lines_without_value: journalUnsigned, journals_used: signsProven,
    sign_check: { compared: both, agree }, items: items.size, items_without_cost: { in_backtest: unvaluedWin, since: unvaluedAfter },
    backtest: { predicted_change: r2(predicted), tally_change: r2(actual), error: r2(predicted - actual), error_pct_of_stock: tallyClosing > 0 ? r2((Math.abs(predicted - actual) / tallyClosing) * 100) : null },
    change_since: r2(since), value_today: r2(tallyClosing + since)
  });
  if (!lines) out.why = 'no_item_lines';
  else if (first == null || first > fromMs + 31 * DAY) out.why = 'item_lines_start_after_the_period';
  else if (toMs - fromMs < 150 * DAY) out.why = 'period_too_short_to_grade';
  else if (!(tallyClosing > 0)) out.why = 'no_stock_value_to_grade_against';
  else if (out.backtest.error_pct_of_stock > 10) out.why = 'backtest_off_by_more_than_10pct';
  else if (out.value_today < 0) out.why = 'negative_stock';
  else out.ok = true;
  return out;
}
/**
 * Do the sales invoice numbers run without gaps? (2026-10-11)
 * Every sales series is numbered 1, 2, 3... within a financial year, so a run of numbers Margyn doesn't hold is
 * invoices Margyn doesn't hold. This needs nothing from Tally and would have caught Care Hygiene's April 2026:
 * 131 of 291 Vasai invoices gone after last year's company file overwrote them, with every screen looking normal.
 * A few gaps a month are normal (invoices deleted in Tally); a month missing more than 10% is not.
 * Returns { series:[...], missing, months:{ 'YYYY-MM': { present, missing } }, short_months:[...] } or null.
 */
function invoiceGaps(vouchers, todayMs) {
  const groups = new Map();
  for (const v of vouchers || []) {
    if (!v) continue;
    const base = v.voucher_base || v.voucher_type || '';
    if (!isSalesType(base)) continue;
    const dt = parseDate(v.date);
    if (!dt || (todayMs != null && dt.getTime() > todayMs)) continue;
    const m = /(\d+)\D*$/.exec(String(v.voucher_number || ''));
    if (!m) continue;
    const name = v.voucher_type_name || v.voucher_type || base;
    const k = name + '|' + dayIso(fyStartMs(dt.getTime()));
    let g = groups.get(k); if (!g) { g = { series: name, fy_from: dayIso(fyStartMs(dt.getTime())), rows: [] }; groups.set(k, g); }
    g.rows.push([+m[1], monthKey(dt), String(v.voucher_number)]);
  }
  const out = { series: [], missing: 0, months: {}, short_months: [] };
  const M = (k) => out.months[k] || (out.months[k] = { present: 0, missing: 0 });
  for (const g of groups.values()) {
    if (g.rows.length < 30) continue;
    g.rows.sort((a, b) => a[0] - b[0]);
    const have = new Map(g.rows.map((r) => [r[0], r]));
    const min = g.rows[0][0], max = g.rows[g.rows.length - 1][0];
    // Not a plain running number (year or date inside it, several books sharing a type): nothing can be said.
    if (have.size < 0.9 * g.rows.length || max - min + 1 > 1.6 * have.size) continue;
    let missing = 0, prev = g.rows[0], longest = null, run = 0, runFrom = null;
    const lead = min > 1 && min - 1 <= Math.max(5, 0.1 * have.size) ? min - 1 : 0;   // the series began at 1
    if (lead) { missing += lead; M(g.rows[0][1]).missing += lead; longest = { from: 1, to: min - 1, n: lead, after: null, before: g.rows[0][2] }; }
    for (const r of g.rows) M(r[1]).present++;
    for (let i = min; i <= max; i++) {
      const r = have.get(i);
      if (r) { if (run && (!longest || run > longest.n)) longest = { from: runFrom, to: i - 1, n: run, after: prev[2], before: r[2] }; run = 0; prev = r; continue; }
      if (!run) runFrom = i;
      run++; missing++; M(prev[1]).missing++;
    }
    out.series.push({ series: g.series, fy_from: g.fy_from, present: have.size, first: g.rows[0][2], last: g.rows[g.rows.length - 1][2], missing, longest_gap: longest });
    out.missing += missing;
  }
  if (!out.series.length) return null;
  out.short_months = Object.keys(out.months).sort().filter((k) => out.months[k].missing >= 10 && out.months[k].missing > 0.1 * (out.months[k].present + out.months[k].missing));
  return out;
}

/* Every voucher once (cancelled left out), INCLUDING stock and manufacturing journals: they don't touch the
   accounts but they do move stock. */
function countedOnceAll(vouchers) {
  const seen = new Set(), out = [];
  for (const v of vouchers || []) {
    if (!v || v.is_cancelled === true) continue;
    if (v.tally_guid) { if (seen.has(v.tally_guid)) continue; seen.add(v.tally_guid); }
    const dt = parseDate(v.date);
    if (dt) out.push([v, dt]);
  }
  return out;
}

/* Manufacturing Journals: the finished item's line is worth what its components cost (Tally values it that
   way), so cost per unit = that value / quantity made. A line moving one item to itself (a repack between
   godowns) says nothing about cost and is skipped. */
/** Tally's own type for a manufacturing journal is "Stock Journal"; only its name says it makes something. */
const isManufacturing = (v) => /manufactur/i.test([v.voucher_type_name, v.voucher_type, v.voucher_base].filter(Boolean).join(' | '));
function assemblyCosts(vouchers) {
  const out = {};
  for (const v of vouchers || []) {
    if (!v || v.is_cancelled === true || !isManufacturing(v) || !Array.isArray(v.items)) continue;
    const lines = v.items.filter((it) => it && it.item);
    if (lines.length < 2) continue;
    const val = (it) => (it.abs_amount != null ? num(it.abs_amount) : Math.abs(num(it.amount)));
    const total = lines.reduce((t, it) => t + val(it), 0);
    // The finished line is the one equal to the sum of all the others.
    const made = lines.find((it) => val(it) > 0 && Math.abs(val(it) - (total - val(it))) <= Math.max(1, 0.02 * val(it)));
    if (!made) continue;
    const parts = lines.filter((it) => it !== made);
    if (parts.every((it) => nameKey(it.item) === nameKey(made.item))) continue;
    const a = out[made.item] || (out[made.item] = { item: made.item, qty: 0, value: 0, value_without_qty: 0, batches: 0, components: {} });
    a.batches++;
    if (num(made.qty) > 0) { a.qty += num(made.qty); a.value += val(made); } else a.value_without_qty += val(made);
    for (const it of parts) {
      const c = a.components[it.item] || (a.components[it.item] = { item: it.item, qty: 0, value: 0 });
      c.qty += num(it.qty); c.value += val(it);
    }
  }
  return out;
}

module.exports = {
  placedForSure,
  bridgeLine,
  computeAnalytics, gstOf, NOT_GST, GST_NAME, TAX_INTEREST, asOfToday, deletedInTally, renamedInTally, priorClassifier, balancePeriod, applyTiedReceivables, invoiceGaps, stockRoll, classifyLedgers, nameKey, dedupe, bucketFromParent, guessBucket, PL_BUCKETS,
  // shared with booksEngine.js so a question answered in chat counts exactly the way the Margin page does
  partyRolesFromVouchers, impliedEntry, assemblyCosts, parseDate, monthKey, normParty,
  isNonAccounting, isCreditNote, isDebitNote, isSalesType, isPurchaseType, IMPLIED_SALES, IMPLIED_PURCHASES
};
