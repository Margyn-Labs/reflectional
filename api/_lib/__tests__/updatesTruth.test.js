/** Run: node api/_lib/__tests__/updatesTruth.test.js
 *  What the WhatsApp updates say, against the entries behind them (23 Dec 2026). A made-up business with three
 *  customers; each case adds the entry in question and reads the message. */
require('./fixedClock').use('2026-12-23T05:00:00Z');
const E = require('../booksEngine'), W = require('../watchBrief'), MW = require('../margynWatch'), CF = require('../cashFlowModel');
let pass = 0, fail = 0;
const check = (n, c, d) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + (d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 700) : ''))); };
const part = (n, fn) => { console.log(n); try { fn(); } catch (e) { check(n + ' ran', false, e.message); } };
const D = '2026-12-23', AT = (d, hm) => new Date(d + 'T' + hm + ':00+05:30');
let n = 0;
const V = (type, date, party, lines) => ({ tally_guid: 'g' + (++n), voucher_type: type, voucher_number: 'V' + n, date, party_name: party, amount: Math.max(...lines.map((l) => Math.abs(l[1]))), is_cancelled: false,
  entries: lines.map((l) => ({ ledger: l[0], amount: l[1], is_party: !!l[2] })) });
const sale = (d, p, a) => V('Sales', d, p, [[p, -a, 1], ['Sales', a]]);
const rec = (d, p, a, into) => V('Receipt', d, p, [[p, a, 1], [into || 'City Bank', -a]]);
const pay = (d, p, a) => V('Payment', d, p, [[p, -a, 1], ['City Bank', a]]);
const GROUPS = { 'City Bank': 'Bank Accounts', 'City OD': 'Bank OD A/c', Sales: 'Sales Accounts', Purchases: 'Purchase Accounts', Rent: 'Indirect Expenses', Alder: 'Sundry Debtors', Birch: 'Sundry Debtors', Cedar: 'Sundry Debtors',
  Mill: 'Sundry Creditors', 'Salary Payable': 'Provisions', 'Output GST': 'Duties & Taxes' };
const OPEN = { 'City Bank': -3000000, 'City OD': 8000000 };
function book(vs, gap) {
  const c = {}; for (const k in GROUPS) c[k] = (OPEN[k] || 0) + ((gap || {})[k] || 0);
  for (const v of vs) for (const e of v.entries) c[e.ledger] += e.amount;
  return { connected: true, company: 'Test', overrides: {}, syncRuns: [], balance_convention: 'same', source: 'tally', bills: [], vouchers: vs.slice(),
    ledgers: Object.keys(GROUPS).map((k) => ({ name: k, parent: GROUPS[k], opening_balance: OPEN[k] || 0, closing_balance: c[k] })) };
}
const read = (b, at, prior) => { const ctx = Object.assign(E.prepare(Object.assign(b, { lastSync: new Date(at - 6e5).toISOString() }), { now: at }), { source: 'tally', source_name: 'Tally' }); return { ctx, snap: W.snapshot(ctx, null, at, prior) }; };
const hist = [];
for (const m of ['04', '05', '06', '07', '08', '09', '10', '11']) { for (const p of ['Alder', 'Birch', 'Cedar']) { hist.push(sale(`2026-${m}-05`, p, 2000000)); if (+m < 8) hist.push(rec(`2026-${m}-25`, p, 2000000)); } hist.push(pay(`2026-${m}-28`, 'Rent', 100000)); }
for (let d = 1; d <= 22; d++) hist.push(sale(`2026-12-${String(d).padStart(2, '0')}`, 'Alder', 200000));
const m0 = read(book(hist), AT(D, '07:30'));
const morningSnap = Object.assign({}, m0.snap, { points: E.insights(m0.ctx).filter((x) => x.kind === 'late').map((x) => ({ key: x.key, kind: x.kind, party: x.party, title: x.title })) });
const pulse = (vs, hm, last, slot) => { const r = read(book(hist.concat(vs)), AT(D, hm), last || morningSnap); return Object.assign(r, { msg: W.pulse(r.ctx, null, r.snap, last || null, morningSnap, [], { slot: slot || 'midday' }) }); };
const evening = (vs) => { const r = read(book(hist.concat(vs)), AT(D, '19:00'), morningSnap); return W.evening(r.ctx, null, r.snap, morningSnap, E.insights(r.ctx), [], [], {}); };
const line = (t, re) => String(t).split('\n').filter((l) => re.test(l)).join(' | ');

part('Who paid', () => {
  for (const [d, what] of [['2026-12-22', 'yesterday'], ['2026-12-19', 'four days ago']]) {
    const t = pulse([rec(d, 'Alder', 500000)], '10:30').msg.text;
    check(`a receipt typed in today but dated ${what} is a payment, not a credit note`, /Alder paid ₹5 L/.test(t) && !/no receipt entered/.test(t), t);
  }
  const one = rec(D, 'Alder', 500000), a = pulse([one], '10:30'), last = Object.assign({}, a.snap, { said: a.msg.said, pulses: 1, sig: a.msg.sig });
  const b = pulse([one, rec(D, 'Alder', 200000)], '15:00', last, 'noon').msg.text;
  check('a second payment is reported as itself (₹2 L), not the day\'s total', /Alder paid ₹2 L/.test(b) && !/paid ₹7 L/.test(b), b);
  const two = pulse([V('Receipt', D, 'Alder', [['Alder', 500000, 1], ['Birch', 400000, 1], ['City Bank', -900000]])], '15:00', null, 'noon').msg.text;
  check('one receipt from two customers: each paid their own', /Alder paid ₹5 L/.test(two) && /Birch paid ₹4 L/.test(two), two);
  const cut = pulse([V('Credit Note', D, 'Alder', [['Alder', 500000, 1], ['Sales', -500000]])], '10:30').msg.text;
  check('a real credit note is still called one', /no receipt entered/.test(cut) && !/Alder paid/.test(cut), cut);
});

part('Evening', () => {
  const small = evening([rec(D, 'Alder', 10000)]).text;
  check('₹10,000 against ₹1.24 Cr isn\'t "sorted"', !/Alder: sorted/.test(small) && /₹1.24 Cr still open/.test(small), small);
  const r = read(book(hist), AT(D, '19:00'), morningSnap), none = W.evening(r.ctx, null, r.snap, morningSnap, [], [], [], {});
  check('a customer who dropped off the list but still owes is still open', /Birch: ₹80 L still open/.test(none.text) && !/sorted/.test(none.text) && none.open >= 1, none.text);
  const od = evening([rec(D, 'Alder', 1000000, 'City OD')]);
  check('a customer paying into the overdraft is money in', /In: ₹10 L/.test(od.text) && /Collected ₹10 L/.test(od.text) && /₹10 L came in today/.test(od.headline), [od.headline, od.text]);
  const sal = evening([pay(D, 'Salary Payable', 1500000)]).text;
  check('salaries paid through a payable account are money out', /Out: ₹15 L/.test(sal), sal);
  const back = evening([rec(D, 'Mill', 800000)]).text;
  check('a supplier\'s refund isn\'t "collected" from customers', /Collected ₹0/.test(back), back);
});

part('Morning', () => {
  const y = read(book(hist), AT('2026-12-21', '19:00')), half = read(book(hist, { 'City Bank': -600000 }), AT('2026-12-22', '07:30'), y.snap), g = read(book(hist), AT(D, '07:30'), half.snap);
  const t = W.morning(g.ctx, null, g.snap, half.snap, [], null, {}).text;
  check('no "null" after a morning with no cash figure', half.snap.cash === null && !/null|undefined|NaN/.test(t), t);
  const ok = read(book(hist), AT('2026-12-22', '07:30')), bk = book(hist.concat([rec('2026-12-22', 'Birch', 1970000)])); bk.vouchers = hist.slice();
  const h = read(bk, AT(D, '07:30'), ok.snap), ht = W.morning(h.ctx, CF.build(h.ctx, {}), h.snap, ok.snap, [], null, {}).text;
  check('half-synced books: no "down since yesterday" and no 7-day cash', h.snap.tie.ok === false && !/since yesterday/.test(ht) && !/Cash in 7 days/.test(ht), ht);
  const p = read(book(hist.filter((v) => v.date < D)), AT(D, '07:30')), pt = line(W.morning(p.ctx, null, p.snap, null, [], null, {}).text, /so far/);
  check('at 7:30 am the pace counts the 22 days that have happened', /in 22 days, on pace for ₹62 L/.test(pt), pt);
  const m = read(book(hist), AT('2026-12-21', '07:30')), wk = W.morning(m.ctx, null, m.snap, null, [], null, { hist: [{ day: '2026-12-14', recv_late30: m.snap.recv_late30 + 900000 }] }).text;
  check('Monday compares late money with a week ago', /down ₹9 L on a week ago/.test(wk), line(wk, /Late money/));
});

part('GST in the updates', () => {
  const g = [], h12 = hist.filter((v) => v.date < '2026-12-16');
  for (const m of ['09', '10', '11']) { g.push(V('Sales', `2026-${m}-06`, 'Birch', [['Birch', -1180000, 1], ['Sales', 680000], ['Output GST', 500000]])); }
  g.push(V('Payment', '2026-10-20', null, [['Output GST', -500000], ['City Bank', 500000]]), V('Payment', '2026-11-20', null, [['Output GST', -300000], ['City Bank', 300000]]));
  const msg = (extra) => { const r = read(book(h12.concat(g, extra)), AT('2026-12-16', '07:30')), pts = E.insights(r.ctx).filter((x) => x.kind === 'gst_due'); return line(W.morning(r.ctx, CF.build(r.ctx, {}), r.snap, null, pts, null, {}).text, /GST for/); };
  const due = msg([]), amounts = new Set((due.match(/₹[\d.,]+ ?(?:L|Cr)?/g) || []).map((x) => x.trim()));
  check('one GST figure in one message', amounts.size === 1 && amounts.has('₹5 L'), due);
  const paid = msg([V('Payment', '2026-12-15', null, [['Output GST', -500000], ['City Bank', 500000]])]);
  check('once it\'s paid, it stops being asked for', paid === '', paid);
});

part('Payments out, short payments, cut text, stopped books', () => {
  const wk = ['2026-11-06', '2026-11-13', '2026-11-20', '2026-11-27', '2026-12-04', '2026-12-11', '2026-12-18'].map((d) => pay(d, 'Mill', 300000));
  const base = hist.concat(wk), mm = read(book(base), AT(D, '07:30')), r = read(book(base.concat([pay(D, 'Mill', 300000)])), AT(D, '10:30'), mm.snap);
  const t = W.pulse(r.ctx, CF.build(r.ctx, {}), r.snap, null, mm.snap, [], { slot: 'midday' }).text || '';
  check('a supplier paid ₹3 L every week isn\'t flagged for being paid ₹3 L', !/went out to Mill/.test(t), t);
  const s = read(book(hist.concat([rec('2026-12-21', 'Birch', 100000), rec('2026-12-21', 'Birch', 900000)])), AT(D, '07:30'));
  const sp = E.insights(s.ctx).filter((x) => x.kind === 'short_paid').map((x) => x.title).join();
  check('two receipts on one day are added up (₹10 L)', /Birch paid ₹10 L/.test(sp), sp);
  let bad = 0; for (let c = 100000; c < 9000000; c += 70000) { const p = MW.updateParams({ text: `Good morning.\n\n*Where you stand*\nBank and cash ${E.inr(c)}, up ₹2.1 L since yesterday morning. Overdraft and loans ${E.inr(c * 13)}.\nCustomers owe you ${E.inr(c * 7.3)}; ${E.inr(c * 3.1)} of it is more than a month late (down ${E.inr(c / 3)} since yesterday).` }, { company: 'X', firstName: 'A', slot: 'morning', now: AT(D, '07:30') })[2]; if (/₹[\d.,]+…$/.test(p)) bad++; }
  check('shortened text never cuts "₹13.8 L" to "₹13.8"', bad === 0, bad);
  const stop = hist.filter((v) => v.date < '2026-11-01').concat([1, 2, 3, 4, 5].map((i) => sale('2026-11-0' + i, 'Alder', 600000)));
  const b = book(stop), at = AT('2026-12-02', '07:30'), ctx = E.prepare(Object.assign(b, { lastSync: '2026-11-05T12:00:00Z' }), { now: at });
  check('books that stop on 5 November: November isn\'t called a bad month', !E.insights(ctx).some((x) => x.kind === 'sales_trend' && /Nov/.test(x.title)), E.insights(ctx).filter((x) => x.kind === 'sales_trend').map((x) => x.title));
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
