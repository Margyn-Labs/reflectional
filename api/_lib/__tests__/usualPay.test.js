/** Run: node api/_lib/__tests__/usualPay.test.js
 *  A bill with no credit period is late once that customer's usual payment time has passed (23 Dec 2026).
 *  Every business here is made up, so the right answer is known before Margyn is asked. */
require('./fixedClock').use('2026-10-07T08:00:00Z');
const fs = require('fs'), path = require('path');
const E = require('../booksEngine'), U = require('../usualPay'), MM = require('../moneyModel'), CH = require('../chaseEngine'), W = require('../watchBrief'), FC = require('../figureCheck');
let pass = 0, fail = 0;
const check = (n, c, d) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + (d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 500) : ''))); };
const part = (n, fn) => { console.log(n); try { fn(); } catch (e) { check(n + ' ran', false, e.stack.slice(0, 300)); } };
const DAY = 86400000, NOW = new Date('2026-10-07T08:00:00Z'), T = Date.parse('2026-10-07T00:00:00Z'), ago = (n) => new Date(T - n * DAY).toISOString().slice(0, 10);
const GROUPS = { Bank: 'Bank Accounts', Sales: 'Sales Accounts', Fast: 'Sundry Debtors', Slow: 'Sundry Debtors', New: 'Sundry Debtors', Terms: 'Sundry Debtors', Drift: 'Sundry Debtors' };

function biz() {
  const V = [], bills = []; let g = 0;
  const v = (type, day, who, ents) => V.push({ tally_guid: 'g' + (++g), voucher_type: type, voucher_number: String(g), date: day, party_name: who, amount: Math.abs(ents[0][1]), is_cancelled: false,
    entries: ents.map((e, i) => ({ ledger: e[0], amount: e[1], is_party: i === 0 })) });
  const sale = (n, who, amt) => v('Sales', ago(n), who, [[who, -amt], ['Sales', amt]]);
  const paid = (n, who, amt) => v('Receipt', ago(n), who, [[who, amt], ['Bank', -amt]]);
  return { V, sale, paid,
    /** An invoice paid `took` days later, for each age. */
    history(who, took, ages, amt) { for (const n of ages) { sale(n, who, amt || 100000); paid(n - took, who, amt || 100000); } },
    /** An invoice still open, as Tally lists it. credit: the days agreed, 0 = none. */
    open(n, who, amt, credit) { sale(n, who, amt); bills.push({ direction: 'receivable', party_name: who, bill_ref: who + n, bill_date: ago(n), due_date: ago(n - (credit || 0)), closing_balance: -amt, overdue_days: Math.max(0, n - (credit || 0)) }); },
    book(x) { const m = {}; for (const e of V.flatMap((q) => q.entries)) m[e.ledger] = (m[e.ledger] || 0) + e.amount;
      return Object.assign({ connected: true, company: 'T', source: 'tally', overrides: {}, syncRuns: [], balance_convention: 'same', bills: bills.map((b) => Object.assign({}, b)), lastSync: NOW.toISOString(),
        ledgers: Object.keys(GROUPS).map((n) => ({ name: n, parent: GROUPS[n], opening_balance: 0, closing_balance: m[n] || 0 })), vouchers: V.slice().sort((a, b) => (a.date < b.date ? -1 : 1)) }, x || {}); },
    ctx(x) { return E.prepare(this.book(x), { now: NOW }); } };
}
const row = (c, ref) => E.billRows(c, 'receivable').find((b) => b.ref === ref);
const AGES = [150, 130, 110, 90, 70];

part('Each customer by their own time', () => {
  const b = biz();
  b.history('Fast', 20, AGES); b.history('Slow', 60, AGES); b.open(40, 'Fast', 300000); b.open(40, 'Slow', 200000); b.open(75, 'Slow', 50000);
  const c = b.ctx();
  check('usually pays in 20 days, bill is 40 days old: 20 days late', row(c, 'Fast40').late === 20, row(c, 'Fast40'));
  check('usually pays in 60 days, bill the same age: not late', row(c, 'Slow40').late === 0, row(c, 'Slow40'));
  check('and 15 days late at 75 days old', row(c, 'Slow75').late === 15, row(c, 'Slow75'));
  const o = E.moneyOwed(c, { direction: 'receivable' });
  check('the answer: ₹5.5 L owed, ₹3.5 L late', o.total === E.inr(550000) && o.overdue.startsWith(E.inr(350000) + ' '), [o.total, o.overdue]);
  check('and says how late is counted', /^3 of 3 open bills .* that customer usually takes to pay/.test(o.how_late_is_counted), o.how_late_is_counted);
  const wc = c.analytics.working_capital;
  check('the Margin page has the same late total', wc.receivables_overdue === 350000 && wc.receivables === 550000, wc);
  check('what is owed doesn\'t change, and still agrees with the books', !FC.check(c).held.length, FC.check(c).held);
  check('one customer: their usual time is in the answer', /^20 days/.test(E.partyProfile(c, { name: 'Fast' }).owes_you.usually_pays_in), E.partyProfile(c, { name: 'Fast' }).owes_you);
});

part('It moves as they pay', () => {
  const b = biz(); b.history('Drift', 20, [170, 160, 150, 140, 130, 120]); b.open(45, 'Drift', 100000);
  check('used to pay in 20 days: 25 days late', row(b.ctx(), 'Drift45').late === 25, row(b.ctx(), 'Drift45'));
  b.history('Drift', 40, [98, 90, 80, 70, 60], 300000);
  const c = b.ctx(), d = U.forParty(c, 'Drift');
  check('now pays in 40: 5 days late', row(c, 'Drift45').late === 5, [row(c, 'Drift45'), d]);
  const s = E.moneyOwed(c, { direction: 'receivable' }).taking_longer_to_pay;
  check('and is named as taking longer: 20 days before, 40 lately', s && s.length === 1 && s[0].used_to_take === '20 days' && s[0].last_60_days === '40 days', s);
  const old = biz(); old.history('Fast', 15, [400, 380, 360]); old.history('Fast', 30, AGES); old.open(28, 'Fast', 100000);
  check('payments from over six months ago don\'t count', row(old.ctx(), 'Fast28').late === 0, U.forParty(old.ctx(), 'Fast'));
});

part('Limits', () => {
  const b = biz(); b.history('Fast', 30, AGES); b.sale(50, 'New', 1000); b.paid(45, 'New', 1000); b.open(40, 'New', 100000);
  check('one payment isn\'t a habit: the usual time over all customers (30 days)', row(b.ctx(), 'New40').late === 10, row(b.ctx(), 'New40'));
  const s = biz(); s.history('Slow', 140, [178, 170, 160, 150]); s.open(100, 'Slow', 100000);
  check('someone who takes 140 days is still late after 90', row(s.ctx(), 'Slow100').late === 10, row(s.ctx(), 'Slow100'));
  const t = biz(); t.history('Terms', 50, AGES); t.open(40, 'Terms', 100000, 15);
  check('a credit period in Tally wins: 15 days agreed, 25 late', row(t.ctx(), 'Terms40').late === 25, row(t.ctx(), 'Terms40'));
  const n = biz(); n.open(40, 'New', 100000);
  check('nobody has paid yet: from the bill date, as before, and said so', row(n.ctx(), 'New40').late === 40 && /count as late from the bill date/.test(E.moneyOwed(n.ctx(), {}).how_late_is_counted), row(n.ctx(), 'New40'));
  const y = biz(); y.history('Fast', 30, AGES); y.open(380, 'New', 200000);
  check('"over a year" goes by how old the bill is', /380 days/.test((E.moneyOwed(y.ctx(), {}).over_a_year_old || { names: [] }).names.join()), E.moneyOwed(y.ctx(), {}).over_a_year_old);
  const z = biz(); z.history('Fast', 30, AGES); z.open(40, 'Fast', 100000);
  check('Zoho Books: each invoice\'s own due date, untouched', row(z.ctx({ source: 'zoho' }), 'Fast40').late === 40 && !z.ctx({ source: 'zoho' }).usualPay, row(z.ctx({ source: 'zoho' }), 'Fast40'));
});

part('Reminders never quote a date nobody agreed', () => {
  const rows = [{ party: 'Fast', amount: 300000, due: ago(20), ref: 'A1', src: 'tally', usual: 20 }];
  const it = CH.chaseItemsFromPosition(MM.position(rows, ago(0)).groups).items[0];
  check('the item says its date is only the usual one', it.usual === true && it.due === ago(20), it);
  for (const tier of ['due', 'overdue_1', 'overdue_2', 'final']) for (const tone of ['friendly', 'firm']) {
    const m = CH.buildChaseMessage({ tier, tonePreset: tone, businessName: 'T', invoiceRef: 'A1', amount: 300000, dueDate: null });
    if (/overdue|\d+ days?\b|due date|now due/.test(m.body)) check(`${tier} ${tone}: no days late`, false, m.body);
  }
  check('every reminder asks for the payment without saying how late it is', true);
  check('an agreed date is still quoted', /20 days overdue/.test(CH.buildChaseMessage({ tier: 'overdue_1', tonePreset: 'firm', businessName: 'T', invoiceRef: 'A1', amount: 1, dueDate: ago(20) }).body));
  const agreed = CH.chaseItemsFromPosition(MM.position([Object.assign({}, rows[0], { usual: undefined })], ago(0)).groups).items[0];
  check('and such an item isn\'t marked', agreed.usual === undefined, agreed);
  const wa = fs.readFileSync(path.join(__dirname, '../../whatsapp.js'), 'utf8'), f = wa.slice(wa.indexOf('async function syncChaseQueueAllSources'), wa.indexOf('return { created, skipped_no_phone, phones_added, sources'));
  check('the reminder list never saves the usual date as a due date', !/due_date: r\.due/.test(f) && /due_date: agreed/.test(f));
});

part('WhatsApp: a new way of counting isn\'t good news', () => {
  const b = biz(); b.history('Slow', 60, AGES); b.open(80, 'Slow', 2000000); b.open(95, 'Slow', 3000000);
  const c = b.ctx(), snap = W.snapshot(c, null, NOW, null);
  check('the update records how late was counted', snap.late_rule === 'usual' && snap.recv_late30 === 3000000, [snap.late_rule, snap.recv_late30]);
  const before = Object.assign({}, snap, { late_rule: undefined, recv_late30: 5000000, day: ago(1), at: ago(1) + 'T02:30:00Z' });
  const m = JSON.stringify(W.morning(c, null, snap, before, [], null, {}));
  check('first morning: says the way of counting changed', /Late is now counted from when each customer usually pays/.test(m), m);
  const again = JSON.stringify(W.morning(c, null, snap, Object.assign({}, before, { late_rule: 'usual' }), [], null, {}));
  check('and not again the day after', !/Late is now counted/.test(again), again);
  const src = fs.readFileSync(path.join(__dirname, '../watchBrief.js'), 'utf8');
  check('every "late money down" line compares like with like', (src.match(/sameLate\((ms|wkAgo), snap\)/g) || []).length === 3);
});

console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
