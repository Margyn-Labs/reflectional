/** Run: node api/_lib/__tests__/balancesBehind.test.js
 *  Each sync reads Tally's balances, then its entries. An entry typed in between reaches Margyn before the balances that
 *  include it (23 Dec 2026: a customer read ₹79,650 low until the next sync). Every case here is read twice: with the
 *  balances behind, and with the same books once Tally's balances have caught up. Both must give the same figures.
 *  All names and amounts are made up. */
require('./fixedClock').use('2026-10-07T08:00:00Z');
const E = require('../booksEngine'), A = require('../tallyAnalytics'), FC = require('../figureCheck'), W = require('../watchBrief'), CF = require('../cashFlowModel');
let pass = 0, fail = 0;
const check = (n, c, d) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + (d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 700) : ''))); };
const part = (n, fn) => { console.log(n); try { fn(); } catch (e) { check(n + ' ran', false, e.stack.slice(0, 400)); } };
const NOW = new Date('2026-10-07T08:00:00Z'), READ = '2026-10-07T07:45:00Z', BEFORE = '2026-10-07T07:31:00Z', AFTER = '2026-10-07T07:46:00Z';
const OPEN = { Bank: -900000, Cash: -40000, 'City OD': 300000, Asha: -100000, Bina: -50000, Chand: 0, Mill: 120000, Loom: 60000, Sales: 0, Purch: 0, Rent: 0, Freight: 0, Capital: 610000, 'Profit & Loss A/c': 0 };
const GROUP = { Bank: 'Bank Accounts', Cash: 'Cash-in-Hand', 'City OD': 'Bank OD A/c', Asha: 'Sundry Debtors', Bina: 'Sundry Debtors', Chand: 'Sundry Debtors', Mill: 'Sundry Creditors', Loom: 'Sundry Creditors',
  Sales: 'Sales Accounts', Purch: 'Purchase Accounts', Rent: 'Indirect Expenses', Freight: 'Direct Expenses', Capital: 'Capital Account', 'Profit & Loss A/c': 'Primary' };
const PNL = ['Sales', 'Purch', 'Rent', 'Freight'];
let seq = 0;
const v = (type, date, a, b, amt, x) => Object.assign({ tally_guid: 'co-' + (++seq).toString(16).padStart(8, '0'), voucher_type: type, voucher_number: String(seq), date, party_name: a, amount: amt, is_cancelled: false, synced_at: BEFORE,
  entries: [{ ledger: a, amount: /Sales|Payment/.test(type) ? -amt : amt, is_party: true }, { ledger: b, amount: /Sales|Payment/.test(type) ? amt : -amt }] }, x || {});
const base = () => { seq = 0; const o = [];
  for (const m of ['04', '05', '06', '07', '08', '09']) o.push(v('Sales', `2026-${m}-04`, 'Asha', 'Sales', 200000), v('Sales', `2026-${m}-06`, 'Bina', 'Sales', 90000), v('Sales', `2026-${m}-08`, 'Chand', 'Sales', 41000), v('Purchase', `2026-${m}-09`, 'Mill', 'Purch', 110000),
    v('Purchase', `2026-${m}-11`, 'Loom', 'Purch', 35000), v('Receipt', `2026-${m}-20`, 'Asha', 'Bank', 180000), v('Receipt', `2026-${m}-22`, 'Bina', 'Cash', 70000), v('Payment', `2026-${m}-24`, 'Mill', 'City OD', 100000), v('Payment', `2026-${m}-26`, 'Rent', 'Bank', 20000), v('Payment', `2026-${m}-27`, 'Freight', 'Cash', 5000));
  return o; };
/** The books with Tally's balances holding `inTally`, and Margyn holding `held`. */
function book(inTally, held, x) {
  const c = Object.assign({}, OPEN);
  for (const q of inTally) for (const e of q.entries) if (e.ledger in c) c[e.ledger] += e.amount;
  c['Profit & Loss A/c'] = PNL.reduce((t, n) => t + c[n], 0);
  return Object.assign({ connected: true, company: 'T', source: 'tally', overrides: {}, syncRuns: [], balance_convention: 'same', bills: [], lastSync: AFTER, diagnostics: { received_at: '2026-10-07T07:47:00Z' },
    ledgers: Object.keys(OPEN).map((n) => ({ name: n, parent: GROUP[n], primary_group: GROUP[n], opening_balance: OPEN[n], closing_balance: c[n], synced_at: READ })), vouchers: held.map((q) => Object.assign({}, q)) }, x || {});
}
const read = (b) => E.prepare(b, { now: NOW });
/** Every figure these balances reach. */
function figures(c) {
  const wc = c.analytics.working_capital, cd = E.cashAndDebt(c).raw, bal = {};
  for (const l of c.ledgers) if (l.name !== 'Profit & Loss A/c') bal[l.name] = Math.round(l.closing_balance);
  const s = W.snapshot(c, null, NOW, null), parties = {};
  for (const [k, p] of CF.partyBalancesToday(c)) parties[k] = Math.round(p.balance);
  return { bal, parties, recv: wc.receivables, pay: wc.payables, adv: wc.customer_advances, cash: Math.round(cd.cash), borrowed: Math.round(cd.borrowed), sales: c.analytics.period.net_sales, profit: c.analytics.period.net_profit_pre_stock,
    bills: E.billRows(c, 'receivable').map((b) => b.party + Math.round(b.amount)).sort().join(), sup: E.billRows(c, 'payable').map((b) => b.party + Math.round(b.amount)).sort().join(), msg: [s.cash, s.borrowed, s.recv_total, s.pay_total], rows: c.rows.length };
}
const diff = (a, b) => Object.keys(a).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).map((k) => [k, a[k], b[k]]);
/** Behind and caught up give the same figures, and neither is held. */
function same(name, late, old) {
  const o = old || base(), n = late.map((q) => Object.assign({}, q, { synced_at: AFTER }));
  const lag = read(book(o, o.concat(n))), ok = read(book(o.concat(n), o.concat(n)));
  const d = diff(figures(lag), figures(ok)), h = FC.check(lag);
  check(name, !d.length, d);
  check('   ...and every check agrees, nothing held', !h.held.length && h.checks.every((x) => x.ok !== false), h.checks.filter((x) => x.ok === false));
  return lag;
}

part('An entry newer than the balances', () => {
  const T = '2026-10-08', D = '2026-10-07';
  base();
  const c = same('invoice dated tomorrow', [v('Sales', T, 'Asha', 'Sales', 79650)]);
  check('the customer owes what they owed: ₹2,20,000', c.ledgers.find((l) => l.name === 'Asha').closing_balance === -220000, c.ledgers.find((l) => l.name === 'Asha'));
  same('invoice dated today', [v('Sales', D, 'Asha', 'Sales', 79650)]);
  const back = same('invoice typed today, dated last month', [v('Sales', '2026-09-12', 'Bina', 'Sales', 33000)]);
  check('a new entry is never taken for one deleted in Tally', !((back.analytics.quality || {}).set_aside_deleted || []).length, (back.analytics.quality || {}).set_aside_deleted);
  same('receipt into the bank', [v('Receipt', D, 'Asha', 'Bank', 50000)]);
  same('receipt dated tomorrow', [v('Receipt', T, 'Bina', 'Cash', 12000)]);
  same('supplier\'s bill today, and one dated tomorrow', [v('Purchase', D, 'Mill', 'Purch', 61000), v('Purchase', T, 'Loom', 'Purch', 27000)]);
  same('supplier paid from the overdraft, and an EMI-like payment dated ahead', [v('Payment', D, 'Loom', 'City OD', 15000), v('Payment', '2026-11-05', 'Rent', 'Bank', 20000)]);
  same('an invoice and its receipt, both new', [v('Sales', D, 'Chand', 'Sales', 88000), v('Receipt', D, 'Chand', 'Bank', 30000)]);
  same('several for one customer, some dated ahead', [v('Sales', D, 'Asha', 'Sales', 10000), v('Sales', T, 'Asha', 'Sales', 21000), v('Receipt', D, 'Asha', 'Bank', 5500), v('Sales', D, 'Bina', 'Sales', 7000)]);
});

part('Later entries already in the balances, and a new one that isn\'t', () => {
  const o = base().concat([v('Sales', '2026-10-08', 'Asha', 'Sales', 517440), v('Payment', '2026-11-05', 'Rent', 'Bank', 20000), v('Payment', '2026-12-05', 'Rent', 'Bank', 20000)]);
  same('the reported case: one of two invoices dated tomorrow is missing from the balance', [v('Sales', '2026-10-08', 'Asha', 'Sales', 79650)], o);
  same('a full read stores every entry again after the balances', [v('Sales', '2026-10-08', 'Asha', 'Sales', 79650), v('Receipt', '2026-10-07', 'Bina', 'Bank', 9000)], o.map((q) => Object.assign({}, q, { synced_at: AFTER })));
  const c = read(book(o, o));
  check('in step: later entries come off and nothing is brought up', !c.balancesBehind && c.ledgers.find((l) => l.name === 'Bank').closing_balance === -(900000 + 6 * 160000), [c.balancesBehind, c.ledgers[0]]);
});

part('Changed or deleted in Tally', () => {
  const o = base(), fut = v('Sales', '2026-10-20', 'Asha', 'Sales', 64000), fut2 = v('Sales', '2026-10-21', 'Asha', 'Sales', 11000), all = o.concat([fut, fut2]);
  const gone = read(book(o.concat([fut2]), all)), truth = figures(read(book(o.concat([fut2]), o.concat([fut2]))));
  check('a later-dated entry deleted in Tally and still held here doesn\'t lower the balance', !diff(figures(gone), truth).length, diff(figures(gone), truth));
  const now = Object.assign({}, fut, { date: '2026-10-07', synced_at: AFTER });
  const moved = read(book(all, o.concat([now, fut2]))), t2 = figures(read(book(o.concat([now, fut2]), o.concat([now, fut2]))));
  check('one re-dated from later to today counts from today', !diff(figures(moved), t2).length, diff(figures(moved), t2));
  const was = v('Sales', '2026-10-05', 'Bina', 'Sales', 40000), edited = Object.assign(v('Sales', '2026-10-05', 'Bina', 'Sales', 46500), { tally_guid: was.tally_guid, synced_at: AFTER });
  const e = read(book(o.concat([was]), o.concat([edited]))), t3 = figures(read(book(o.concat([edited]), o.concat([edited]))));
  check('an amount changed after the balances were read: the new amount', !diff(figures(e), t3).length, diff(figures(e), t3));
  const del = o[3], d = read(book(o.filter((q) => q !== del), o)), t4 = figures(read(book(o.filter((q) => q !== del), o.filter((q) => q !== del))));
  check('an old entry deleted in Tally is still set aside', !diff(figures(d), t4).length, diff(figures(d), t4));
});

part('A deleted entry and new ones on the same bank account', () => {
  const o = base(), gone = v('Payment', '2026-10-03', 'Loom', 'Bank', 67100), kept = v('Receipt', '2026-10-02', 'Bina', 'Bank', 4000);
  const n = [v('Receipt', '2026-10-06', 'Asha', 'Bank', 29691), v('Receipt', '2026-10-07', 'Chand', 'Bank', 15695), v('Receipt', '2026-10-07', 'Bina', 'Bank', 47146), v('Payment', '2026-10-07', 'Rent', 'Bank', 1583)].map((q) => Object.assign(q, { synced_at: AFTER }));
  const truth = figures(read(book(o.concat([kept], n), o.concat([kept], n)))), c = read(book(o.concat([kept]), o.concat([gone, kept], n))), h = FC.check(c);
  check('both are told apart: every figure right', !diff(figures(c), truth).length, diff(figures(c), truth));
  check('...and nothing held', !h.held.length, h.checks.filter((x) => x.ok === false));
  const s = read(book(o.concat([kept], n), o.concat([gone, kept], n)));
  check('the same once the balances catch up', !diff(figures(s), truth).length && !FC.check(s).held.length, [diff(figures(s), truth), FC.check(s).held]);
});

part('What can\'t be settled is held, not guessed', () => {
  const o = base(), n = Object.assign(v('Sales', '2026-10-07', 'Asha', 'Sales', 79650), { synced_at: AFTER }), odd = v('Sales', '2026-10-06', 'Asha', 'Rent', 12345);
  const c = read(book(o.concat([odd]), o.concat([n]))), h = FC.check(c);
  check('a balance out by something no entry explains: what customers owe waits', h.held.includes('receivables') && c.balancesBehind.unsettled.includes('Asha'), [h.held, c.balancesBehind]);
  check('and cash, which agrees, doesn\'t', !h.held.includes('cash'), h.held);
  const s = Object.assign(v('Sales', '2026-10-07', 'New Shop', 'Sales', 30000), { synced_at: AFTER }), k = FC.check(read(book(o, o.concat([s]))));
  check('a customer made since the balances were read has no balance yet: the total waits', k.held.includes('receivables') && !k.held.includes('cash'), k.held);
  const b = book(o.concat([odd]), o), g = FC.check(read(b));
  check('an old difference no new entry touches is reported to Ops, not held', !g.held.includes('receivables') && g.checks.some((x) => x.key === 'entries_receivables' && x.ok === false), g.held);
  const x = book(o, o.concat([Object.assign({}, n, { date: '2026-10-08' })])); x.ledgers.forEach((l) => delete l.synced_at);
  check('rows that don\'t say when they were read: a later entry still never lowers a balance it isn\'t in', read(x).ledgers.find((l) => l.name === 'Asha').closing_balance === -220000);
});

part('Tally whose balances stop at today', () => {
  const o = base(), f = [v('Payment', '2026-10-20', 'Rent', 'Bank', 20000), v('Payment', '2026-10-21', 'Mill', 'City OD', 30000)], n = Object.assign(v('Payment', '2026-10-22', 'Loom', 'Bank', 7000), { synced_at: AFTER });
  const a = figures(read(book(o, o.concat(f, [n])))), b = figures(read(book(o, o)));
  check('later entries, new or not, never come off', a.cash === b.cash && a.borrowed === b.borrowed && a.pay === b.pay, [a.cash, b.cash, a.borrowed, b.borrowed]);
});

part('300 random syncs', () => {
  let r = 7; const rnd = (n) => { r = (r * 1103515245 + 12345) % 2147483648; return r % n; };
  let wrong = 0, held = 0, first = null; const P = [['Sales', 'Asha', 'Sales'], ['Sales', 'Bina', 'Sales'], ['Receipt', 'Asha', 'Bank'], ['Receipt', 'Chand', 'Cash'], ['Purchase', 'Mill', 'Purch'], ['Payment', 'Loom', 'City OD'], ['Payment', 'Rent', 'Bank']];
  for (let i = 0; i < 300; i++) {
    const mk = () => { const [t, a, b] = P[rnd(P.length)]; const day = rnd(14) - 5; return v(t, new Date(Date.parse('2026-10-07') + day * 86400000).toISOString().slice(0, 10), a, b, 1000 + rnd(900000)); };
    const o = base(); for (let j = rnd(6); j > 0; j--) o.push(mk());
    const some = []; for (let j = rnd(4); j > 0; j--) some.push(Object.assign(mk(), { synced_at: AFTER }));   // stored after, but already in the balances
    const n = []; for (let j = 1 + rnd(6); j > 0; j--) n.push(Object.assign(mk(), { synced_at: AFTER }));
    const all = o.concat(some, n), lag = read(book(o.concat(some), all)), d = diff(figures(lag), figures(read(book(all, all))));
    if (FC.check(lag).held.length) held++; else if (d.length) { wrong++; first = first || d; }
  }
  check('never a wrong figure that isn\'t held', wrong === 0, [wrong, first]);
  check('and almost none has to be held', held <= 3, held);
});

console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
