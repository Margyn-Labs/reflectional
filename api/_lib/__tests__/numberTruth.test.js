/** Run: node api/_lib/__tests__/numberTruth.test.js
 *  Every figure against the entries it comes from (23 Dec 2026). Each case is a business built here, entry by entry,
 *  so the right answer is known before Margyn is asked. All names and amounts are made up. */
require('./fixedClock').use('2026-10-07T08:00:00Z');
const E = require('../booksEngine'), CF = require('../cashFlowModel'), S = require('../cashFlowStatement');
const A = require('../tallyAnalytics'), CH = require('../chaseEngine'), MM = require('../moneyModel'), CP = require('../cfoPack');
let pass = 0, fail = 0;
const check = (n, c, d) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + (d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 400) : ''))); };
/** A case that throws fails; it never hides the ones after it. */
const part = (n, fn) => { console.log(n); try { fn(); } catch (e) { check(n + ' ran', false, e.message); } };
const DAY = 86400000, D = (s) => Date.parse(s + 'T00:00:00Z'), iso = (t) => new Date(t).toISOString().slice(0, 10), NOW = '2026-10-07', T = D(NOW);
const near = (a, b, tol) => Math.abs(a - b) <= (tol == null ? 1 : tol);

const GROUPS = {
  Bank: 'Bank Accounts', 'Sweep FD': 'Deposits (Asset)', Cash: 'Cash-in-Hand', 'City OD': 'Bank OD A/c', Asha: 'Sundry Debtors', Bina: 'Sundry Debtors', Chand: 'Sundry Debtors',
  Mill: 'Sundry Creditors', Loom: 'Sundry Creditors', Sales: 'Sales Accounts', Purch: 'Purchase Accounts', Rent: 'Indirect Expenses', 'Term Loan': 'Secured Loans', 'Friend Loan': 'Unsecured Loans',
  'Interest on Loan': 'Indirect Expenses', 'Interest on TDS': 'Indirect Expenses', 'Output CGST': 'Duties & Taxes', 'Input CGST': 'Duties & Taxes', 'GST PAID': 'Provisions',
  'TDS Payable': 'Duties & Taxes', 'Salary Payable': 'Provisions', Capital: 'Capital Account'
};
/** entries: [ledger, amount (Tally: debit negative), is party]. */
function biz(open) {
  const V = []; let g = 0; const o = open || {};
  const v = (type, date, party, ents, x) => V.push(Object.assign({ tally_guid: 'g' + (++g), voucher_type: type, voucher_number: String(g), date, party_name: party || null,
    amount: Math.abs((ents.find((e) => e[2]) || ents[0] || [0, 0])[1]), is_cancelled: false, entries: ents.map((e) => ({ ledger: e[0], amount: e[1], is_party: !!e[2] })) }, x || {}));
  const book = (extra) => { const m = {}; for (const x of V) for (const e of x.entries) m[e.ledger] = (m[e.ledger] || 0) + e.amount;
    return Object.assign({ connected: true, company: 'T', source: 'tally', overrides: {}, syncRuns: [], balance_convention: 'same', bills: [],
      ledgers: Object.keys(GROUPS).map((n) => ({ name: n, parent: GROUPS[n], opening_balance: o[n] || 0, closing_balance: (o[n] || 0) + (m[n] || 0) })), vouchers: V.slice().sort((a, b) => (a.date < b.date ? -1 : 1)) }, extra || {}); };
  return { V, v, book, ctx: (extra) => E.prepare(book(extra), { now: new Date(NOW + 'T08:00:00Z') }) };
}
const sale = (b, d, who, amt) => b.v('Sales', d, who, [[who, -amt, 1], ['Sales', amt]]);
const receipt = (b, d, who, amt, into) => b.v('Receipt', d, who, [[who, amt, 1], [into || 'Bank', -amt]]);
const pay = (b, d, who, amt, from) => b.v('Payment', d, who, [[who, -amt, 1], [from || 'Bank', amt]]);
const buy = (b, d, who, amt) => b.v('Purchase', d, who, [[who, amt, 1], ['Purch', -amt]]);

part('GST: charged and claimed, not moved', () => {
  const b = biz();
  b.v('Sales', '2026-08-10', 'Asha', [['Asha', -1180000, 1], ['Sales', 1000000], ['Output CGST', 180000]]);
  b.v('Purchase', '2026-08-12', 'Mill', [['Mill', 750000, 1], ['Purch', -500000], ['Input CGST', -90000]]);
  b.v('Journal', '2026-08-31', null, [['Output CGST', -180000], ['Input CGST', 90000], ['GST PAID', 90000]]);   // month-end set-off
  b.v('Payment', '2026-09-20', null, [['GST PAID', -90000], ['Bank', 90000]]);
  const c = b.ctx(), g = (c.analytics.gst_estimate || []).find((x) => x.month === '2026-08');
  check('GST for the month = charged less claimed (₹90,000), not cancelled by the set-off entry', g && near(g.net_payable_estimate, 90000), g);
  const s9 = (c.analytics.gst_estimate || []).find((x) => x.month === '2026-09');
  check('paying GST isn\'t a month with GST of its own', !s9 || near(s9.net_payable_estimate, 0), s9);
  const tot = E.breakdown(c, { measure: 'ledger', ledger: 'GST PAID' });
  check('the payment through a Provisions account is GST, not a transfer', CF.cashEvents(c).filter((e) => e.category === 'tax' && near(e.amount, -90000)).length === 1, tot && CF.cashEvents(c));
});

part('No GST charged on sales', () => {
  const b = biz();
  for (const m of ['07', '08', '09']) { sale(b, `2026-${m}-05`, 'Asha', 200000); b.v('Purchase', `2026-${m}-08`, 'Mill', [['Mill', 118000, 1], ['Purch', -100000], ['Input CGST', -18000]]); }
  const c = b.ctx(), x = E.cashAndDebt(c);
  check('no "-₹18,000 GST payable" when sales carry no GST: said in words', !x.gst_estimate && /No GST is charged on sales/.test(x.gst || ''), [x.gst_estimate, x.gst]);
});

part('Money in and out is what the bank and cash accounts did', () => {
  const b = biz({ Bank: -1000000, Asha: -100000, Bina: -250000, Chand: -300000 });
  b.v('Receipt', '2026-09-01', 'Asha', [['Asha', 100000, 1], ['Bina', 200000], ['Chand', 300000], ['Bank', -600000]]);
  b.v('Payment', '2026-09-02', 'Mill', [['Mill', -100000, 1], ['Loom', -400000], ['Bank', 500000]]);
  b.v('Contra', '2026-09-03', null, [['Sweep FD', -250000], ['Bank', 250000]]);
  b.v('Contra', '2026-09-04', null, [['City OD', -150000], ['Bank', 150000]]);
  b.v('Receipt', '2026-09-05', 'Capital', [['Capital', 70000, 1], ['Bank', -70000]]);
  const c = b.ctx(), s = E.summary(c, {});
  check('one receipt for three customers counts in full', s.money_received_from_customers === E.inr(600000), s.money_received_from_customers);
  check('other money in is the owner\'s ₹70,000 only; moving money between own accounts isn\'t income', String(s.other_money_in).startsWith(E.inr(70000) + ' '), s.other_money_in);
  check('money paid out is the ₹5 L to suppliers only', String(s.money_paid_out).startsWith(E.inr(500000) + ' '), s.money_paid_out);
  const rows = E.breakdown(c, { measure: 'receipts', by: 'customer' }).rows;
  check('each customer on the receipt gets their own share', rows.length === 3 && ['Asha', 'Bina', 'Chand'].every((n, i) => (rows.find((r) => r.name === n) || {}).amount === E.inr((i + 1) * 100000)), rows);
  const p = E.partyProfile(c, { name: 'Bina' });
  check('a customer who is second on the receipt still shows as having paid', p.owes_you && p.owes_you.paid_you_this_fy === E.inr(200000), p.owes_you);
  check('and the receipt is found by their name', E.findEntries(c, { party: 'Bina', kind: 'receipt' }).found === 1);
});

part('What is owed is one figure everywhere', () => {
  const b = biz({ Bank: -5000000 });
  for (let i = 0; i < 24; i++) { const d = iso(D('2026-04-06') + i * 7 * DAY); buy(b, d, 'Mill', 100000); buy(b, d, 'Loom', 50000); if (i < 20) pay(b, iso(D(d) + 3 * DAY), 'Mill', 100000); sale(b, d, 'Asha', 300000); if (i < 18) receipt(b, iso(D(d) + 5 * DAY), 'Asha', 300000); }
  // Tally lists one stray supplier bill and customers' bills that were paid but never matched.
  const bills = [{ direction: 'payable', party_name: 'Loom', bill_ref: 'OLD', bill_date: '2026-04-06', due_date: '2026-04-06', closing_balance: 20000 }];
  for (let i = 0; i < 24; i++) bills.push({ direction: 'receivable', party_name: 'Asha', bill_ref: 'S' + i, bill_date: iso(D('2026-04-06') + i * 7 * DAY), due_date: iso(D('2026-04-06') + i * 7 * DAY), closing_balance: -300000 });
  const c = b.ctx({ bills }), w = c.analytics.working_capital;
  check('suppliers: Margin\'s figure = the supplier ledgers (₹16 L), not the one stray bill', near(w.payables, 1600000), w.payables);
  check('and the same as the list of who is owed', E.moneyOwed(c, { direction: 'payable' }).total === E.inr(1600000), E.moneyOwed(c, { direction: 'payable' }).total);
  check('customers: Margin\'s figure = the customer ledger (₹18 L), not every bill Tally still lists', near(w.receivables, 1800000) && E.moneyOwed(c, { direction: 'receivable' }).total === E.inr(1800000), w.receivables);
  check('days to get paid uses that same ₹18 L', near(w.dso_days, 1800000 / w.billed_90d * 90, 0.1), [w.dso_days, w.billed_90d]);
});

part('Week by week: the same totals as the other pages', () => {
  const b = biz({ Bank: -5000000 });
  for (let i = 0; i < 20; i++) { const d = iso(D('2026-05-04') + i * 7 * DAY); sale(b, d, 'Asha', 100000); buy(b, d, 'Mill', 50000); }
  pay(b, '2026-09-10', 'Loom', 400000);   // an advance to a supplier who has sent nothing yet
  receipt(b, '2026-09-11', 'Bina', 300000);   // and one from a customer
  const h = CF.positionHistory(b.ctx()), wk = h.weeks.filter((w) => w.date < '2026-09-10').pop(), n = b.V.filter((v) => v.voucher_type === 'Purchase' && v.date <= wk.date).length;
  check('suppliers are owed ₹10 L; the advance to another isn\'t taken off', h.payables_today === 1000000 && h.receivables_today === 2000000, [h.payables_today, h.receivables_today]);
  check('and an earlier week is what was owed then', wk.payables === n * 50000 && wk.receivables === n * 100000, [wk, n]);
});

part('"Late" says what it is counted from', () => {
  const b = biz(); sale(b, '2026-09-01', 'Asha', 100000); sale(b, '2026-09-01', 'Bina', 200000);
  const bill = (p, r, due, a) => ({ direction: 'receivable', party_name: p, bill_ref: r, bill_date: '2026-09-01', due_date: due, closing_balance: -a });
  const c = b.ctx({ bills: [bill('Asha', 'A1', '2026-09-01', 100000), bill('Bina', 'B1', '2026-10-31', 200000)] }), o = E.moneyOwed(c, { direction: 'receivable' });
  check('one bill of two has no credit period: said, with its amount', /^1 of 2 open bills \(₹1 L\) have no credit period/.test(o.how_late_is_counted || ''), o.how_late_is_counted);
  check('and only that one is late', o.overdue.startsWith('₹1 L '), o.overdue);
});

part('Borrowing', () => {
  const b = biz({ Bank: -1000000, 'Term Loan': 500000, 'Friend Loan': -7500 });
  b.v('Payment', '2026-08-05', null, [['Interest on Loan', -20000], ['Interest on TDS', -300], ['Bank', 20300]]);
  const x = E.cashAndDebt(b.ctx());
  check('an account that owes the business isn\'t shown as "-₹7,500 owed"', x.total_borrowed === E.inr(500000) && !x.loans_and_overdraft.some((l) => /^-/.test(l.owed)), x.loans_and_overdraft);
  check('interest on late TDS is a tax cost, not loan interest', x.interest_paid_this_fy === E.inr(20000), x.interest_paid_this_fy);
  const o = biz({ Bank: -1000000 }); GROUPS['Metro OD A/c'] = 'Bank Accounts';
  o.v('Payment', '2026-08-05', 'Mill', [['Mill', -400000, 1], ['Metro OD A/c', 400000]]);
  const oc = o.ctx(), y = E.cashAndDebt(oc); delete GROUPS['Metro OD A/c'];
  check('an overdraft kept under Bank Accounts is borrowing once, not also negative cash', near(oc.analytics.cash.total, 1000000) && y.total_borrowed === E.inr(400000), [oc.analytics.cash.total, y.total_borrowed]);
});

part('An entry deleted in Tally: which of three alike', () => {
  const led = new Map([['bank', 800000 * 2], ['mill', -800000 * 2]]);
  const row = (date, at) => [{ date, voucher_type: 'Payment', synced_at: at, entries: [{ ledger: 'Mill', amount: -800000 }, { ledger: 'Bank', amount: 800000 }] }, new Date(date + 'T00:00:00Z')];
  const rows = [row('2026-04-29', '2026-10-07T03:01:00Z'), row('2026-09-18', '2026-10-07T03:04:00Z'), row('2026-09-18', '2026-10-07T03:04:00Z')];
  const gone = A.deletedInTally(led, rows, 1);
  check('the one entered twice goes, not an old payment read minutes earlier', gone.length === 1 && gone[0].date === '2026-09-18', gone.map((x) => x.date));
});

part('Kits: cost from the manufacturing entry', () => {
  const b = biz(), it = (item, qty, amt) => ({ item, qty, unit: 'nos', amount: amt, abs_amount: Math.abs(amt) });
  b.v('Purchase', '2026-08-01', 'Mill', [['Mill', 10000, 1], ['Purch', -10000]], { items: [it('Swab', 100, -10000)] });
  b.v('MANUFACTURING JOURNAL', '2026-08-02', null, [], { voucher_base: 'Stock Journal', items: [it('First Aid Kit', 10, -5000), it('Swab', 50, 5000)] });
  b.v('Sales', '2026-08-10', 'Asha', [['Asha', -6000, 1], ['Sales', 6000]], { items: [it('First Aid Kit', 10, 6000)] });
  const c = b.ctx(), k = c.unitCost('First Aid Kit'), row = E.products(c, {}).items.find((x) => x.item === 'First Aid Kit');
  check('a kit costs its parts (₹500 each) when Tally files the entry as a Stock Journal', k.cost === 500 && k.basis === 'assembly', k);
  check('so its margin is known: ₹1,000 on ₹6,000', row && row.margin === E.inr(1000), row);
  check('and the Margin page agrees', (c.analytics.items || []).some((x) => x.item === 'First Aid Kit' && near(x.avg_cost != null ? x.avg_cost : x.unit_cost, 500)), (c.analytics.items || []).find((x) => x.item === 'First Aid Kit'));
});

/* A steady business: ₹3 L sold every Monday and paid 28 days on; ₹2 L bought every Tuesday, ₹2 L paid every Friday. */
function steady(o) {
  const x = o || {}, b = biz({ Bank: -20000000, 'Term Loan': 5000000 });
  for (let t = D('2026-04-01'); t < T; t += DAY) {
    const w = new Date(t).getUTCDay(), dm = new Date(t).getUTCDate(), ds = iso(t);
    if (w === 1) { sale(b, ds, 'Asha', 300000); if (t + 28 * DAY < T) receipt(b, iso(t + 28 * DAY), 'Asha', 300000); }
    if (w === 2 && !(x.stopBuying && t >= D(x.stopBuying))) buy(b, ds, 'Mill', 200000);
    if (w === 5 && t >= D('2026-05-01')) pay(b, ds, 'Mill', 200000);
    if (x.emi && dm === 5) b.v('Payment', ds, null, [['Term Loan', -100000], ['Interest on Loan', -20000], ['Bank', 120000]]);
    if (x.sweep && w === 3) b.v('Contra', ds, null, [['Sweep FD', -500000], ['Bank', 500000]]);
    if (x.tds && dm === 7) b.v('Payment', ds, null, [['TDS Payable', -50000], ['Bank', 50000]]);
    if (x.salary && dm === 1) { b.v('Payment', ds, null, [['Salary Payable', -80000], ['Bank', 80000]]); }
    if (x.gst && dm === 28) b.v('Journal', ds, null, [['Output CGST', 90000], ['Asha', -90000]]);
  }
  return b;
}
const P = (f, k) => f.parts[k] || 0, last = (f) => f.weeks[12].close;

part('Forecast', () => {
  const base = CF.build(steady().ctx());
  { const b = steady(); receipt(b, NOW, 'Asha', 1200000); const f = CF.build(b.ctx());
    check('a customer who paid today isn\'t also expected to pay again', f.opening === base.opening + 1200000 && P(f, 'customers_open') < 1, f.parts); }
  { const b = steady({ emi: 1 }); for (const d of ['2026-11-05', '2026-12-05', '2027-01-05']) b.v('Payment', d, null, [['Term Loan', -100000], ['Interest on Loan', -20000], ['Bank', 120000]]);
    const f = CF.build(b.ctx());
    check('an EMI already entered for its month is counted once (3 × ₹1.2 L)', near(P(f, 'known_ahead') + P(f, 'recurring'), -360000), f.parts); }
  { const b = steady(); pay(b, '2026-10-15', 'Mill', 200000); pay(b, '2026-10-22', 'Mill', 200000); const f = CF.build(b.ctx());
    check('a supplier cheque entered ahead replaces that much of the supplier forecast', near(P(f, 'suppliers') + P(f, 'known_ahead'), P(base, 'suppliers'), 2), [f.parts, base.parts]); }
  { const f = CF.build(steady({ sweep: 1 }).ctx());
    check('money swept into the bank\'s deposit is still your cash: same forecast, same accuracy', near(last(f), last(base), 2) && f.self_check.error_by_week[4].typical_miss <= base.self_check.error_by_week[4].typical_miss + 1, [last(f), last(base), f.self_check.error_by_week[4]]); }
  { const c = steady().ctx(), f = CF.build(c, { promises: [{ party: 'Asha', amount: 5000000, date: '2026-08-01' }] });
    check('a promise from August that was never kept adds nothing', near(last(f), last(base), 2), [last(f), last(base)]);
    const g = CF.build(c, { promises: [{ party: 'Asha', amount: 5000000, date: '2026-10-12' }] });
    check('and nobody is expected to pay more than they owe', P(g, 'promised') <= 1200000 + 1, g.parts); }
  { const f = CF.build(steady({ tds: 1, salary: 1 }).ctx()), r = f.drivers.recurring.map((x) => [x.ledger, x.amount]);
    check('monthly TDS and salaries paid through a payable account are in the forecast', r.some((x) => x[0] === 'TDS Payable' && x[1] === 50000) && r.some((x) => x[0] === 'Salary Payable' && x[1] === 80000), r); }
  { const b = steady({ gst: 0 });
    for (const m of ['05', '06', '07', '08', '09']) { b.v('Sales', `2026-${m}-11`, 'Bina', [['Bina', -750000, 1], ['Sales', 500000], ['Output CGST', 90000]]); b.v('Receipt', `2026-${m}-12`, 'Bina', [['Bina', 750000, 1], ['Bank', -750000]]);
      if (m !== '05') { b.v('Journal', `2026-${m}-01`, null, [['Output CGST', -90000], ['GST PAID', 90000]]); b.v('Payment', `2026-${m}-20`, null, [['GST PAID', -90000], ['Bank', 90000]]); } }
    const f = CF.build(b.ctx()), g = f.drivers.gst_next;
    check('GST of ₹90,000 a month, paid through a Provisions account, is in the forecast', g && near(g.amount, 90000, 100) && !g.paid_from_elsewhere && P(f, 'gst') <= -180000, [g, f.parts.gst]); }
  { const f = CF.forecast(steady({ stopBuying: '2026-07-15' }).ctx(), { asOfMs: T, opening: 0, supplierMethod: 'pace', supplierFactor: 1 });
    const owed = -CF.partyBalancesToday(steady({ stopBuying: '2026-07-15' }).ctx()).get('mill').balance;
    check('suppliers can\'t be paid much more than is owed to them', -P(f, 'suppliers') <= Math.max(0, owed) + 200000 * 2 + 1, [owed, f.parts.suppliers]); }
  { const mk = biz({ Bank: -2000000 });
    for (let t = D('2026-04-01'); t < T; t += DAY) { const w = new Date(t).getUTCDay(), ds = iso(t); if (w === 1) { sale(mk, ds, 'Asha', 100000); if (t + 42 * DAY < T) receipt(mk, iso(t + 42 * DAY), 'Asha', 100000); } if (w === 3) mk.v('Sales', ds, 'Cash', [['Cash', -400000, 1], ['Sales', 400000]]); }
    const f = CF.forecast(mk.ctx(), { asOfMs: T, opening: 0 });
    check('cash sales come in the week they\'re made, not after the credit customers\' six weeks', f.weeks[1].in >= 400000, f.weeks.slice(0, 3)); }
  { const runs = [{ run_date: '2026-09-01', daily_close: new Array(91).fill(1000000) }], pts = [{ date: '2026-09-28', cash: 3000000 }];
    const a = CF.accuracyFromRuns(runs, pts, [{ ms: D('2026-09-10'), amount: 2000000 }]).find((x) => x.horizon_days === 28);
    check('a loan taken in between isn\'t scored as a forecasting miss', a && a.error === 0, a); }
});

part('Cash flow statement', () => {
  const b = biz({ Bank: -1000000 });
  receipt(b, '2026-05-01', 'Asha', 1000.4); pay(b, '2026-05-02', 'Mill', 500.4);
  for (const [l, a] of [['Rent', 300.4], ['TDS Payable', 100.4], ['Term Loan', 10.4], ['Interest on Loan', 11.4], ['Capital', 12.4]]) b.v('Payment', '2026-05-03', null, [[l, -a], ['Bank', a]]);
  b.v('Payment', '2026-06-20', null, [['GST PAID', -90000], ['Bank', 90000]]);
  const s = S.yearStatement(b.ctx());
  check('rounding a dozen lines doesn\'t say "isn\'t explained by the entries"', s.checks.ties === true && s.total.unexplained === 0, [s.checks, s.total.unexplained]);
  const tax = s.total.owner[0].lines.find((l) => l.key === 'tax');
  check('GST paid through a Provisions account is on the GST line', near(tax.amount, -90100, 1), tax);
});

part('Reminders ask for what is late', () => {
  const ago = (n) => iso(T - n * DAY);
  const rows = [{ party: 'Asha', amount: 100000, due: ago(45), ref: 'INV-1', src: 'tally' }, { party: 'Asha', amount: 400000, due: ago(-20), ref: 'INV-9', src: 'tally' }, { party: 'Bina', amount: 250000, due: ago(180), ref: 'Carried from last year', src: 'tally' }];
  const items = CH.chaseItemsFromPosition(MM.position(rows, NOW).groups).items, a = items.find((i) => i.party === 'Asha'), z = items.find((i) => i.party === 'Bina');
  check('₹1 L is 45 days late, not the whole ₹5 L', a.amount === 100000 && a.ref === 'INV-1', a);
  check('"Carried from last year" is never quoted as an invoice number', z.ref === null, z);
  check('"day after tomorrow" is two days away', CH.parsePromiseDate('will pay day after tomorrow') === '2026-10-09', CH.parsePromiseDate('will pay day after tomorrow'));
  check('a UTR number or a date isn\'t an amount', CH.parseAmount('paid by neft UTR 412345678901') === null && CH.parseAmount('will pay by 15-01-2027') === null && CH.parseAmount('will pay 50,000 by 15 Jan 2027') === 50000, [CH.parseAmount('paid by neft UTR 412345678901'), CH.parseAmount('will pay by 15-01-2027')]);
});

part('CFO pack: the month on the cover', () => {
  const b = biz({ Bank: -1000000 });
  for (const [m, amt] of [['06', 200000], ['07', 300000], ['08', 400000], ['09', 700000]]) { b.v('Sales', `2026-${m}-05`, 'Asha', [['Asha', -amt * 1.18, 1], ['Sales', amt], ['Output CGST', amt * 0.18]]); receipt(b, `2026-${m}-25`, 'Asha', amt); }
  const m = CP.monthFromBooks(b.ctx(), '2026-09');
  check('September\'s own sales, month-end cash and GST, not an average or today\'s', near(m.revenue, 700000) && near(m.cash, 2600000) && near(m.gst_payable, 126000), m);
});

part('Smaller ones', () => {
  const b = biz(); for (const m of ['06', '07', '08', '09']) { b.v('Sales', `2026-${m}-05`, 'Cash', [['Cash', -900000, 1], ['Sales', 900000]]); sale(b, `2026-${m}-06`, 'Asha', 100000); }
  const c = b.ctx();
  check('counter sales aren\'t "one buyer who is 90% of your sales"', !E.insights(c).some((x) => x.kind === 'concentration' && /cash/i.test(x.title)) && E.concentration(c).top1.party === 'Asha', E.concentration(c));
  check('sales with no items: said so, not "Tally hasn\'t sent them yet"', /carry no items/.test(E.products(c, {}).note || ''), E.products(c, {}).note);
});

/* The app's own files, run the way the browser does. */
const fs = require('fs'), path = require('path'), vm = require('vm'), appJs = (f) => fs.readFileSync(path.join(__dirname, '../../../app/js', f), 'utf8');
const POS = { receivables: { coverage: { tally: { basis: 'bills_tied_to_ledgers' } }, groups: [{ primary: 'tally', by: { tally: { rows: [{ amount: 300, days: -10 }, { amount: 200, days: 5 }] } } }] },
  payables: { coverage: { tally: { basis: 'supplier_ledgers' } }, groups: [{ primary: 'tally', by: { tally: { rows: [{ amount: 9000, days: -3 }] } } }] } };
const RAW = { receivable_total: 43000, payable_total: 25, overdue_total: 43025, receivable_over_90: 40000, payable_due_30d: 25 };
async function reading(canLoad, pos) {
  const saved = [], g = vm.createContext({ console: { error() {}, log() {} }, Math, Number, isFinite, Date, JSON, Object, Array, String, Promise, daysFromToday: () => 0, mgMarCompany: '', receivables: [], payables: [], SAVED: saved,
    zohoConnected: false, zohoVitals: null, odooConnected: false, odooStatus: null, currentUser: { id: 'u' }, mgPos: null, mgMar: { books_source: 'tally', pnl: [], gst_estimate: [] }, snapshots: [],
    tallyData: { connected: true, bills: RAW, vouchers: { sales_30d: 1000 }, ledgers: { items: [] } }, logLedgerEvent: async () => {} });
  g.mgLoadPosition = async () => { if (canLoad) g.mgPos = pos || POS; };
  vm.runInContext(appJs('15-scoring.js') + '\n;saveSnapshot = async (x) => { SAVED.push(x); }; this.__go = resolveAndSaveSnapshot;', g);
  await g.__go();
  return saved;
}
(async () => {
  console.log('The app');
  const a = await reading(true).catch((e) => [{ err: e.message }]);
  check('a Pulse reading waits for the list of who owes what (₹500 and ₹9,000), not Tally\'s raw bills', a.length === 1 && a[0].recvTotal === 500 && a[0].paySoon === 9000, a);
  const b = await reading(false).catch((e) => [{ err: e.message }]);
  check('and if that list can\'t load, no wrong reading is saved', b.length === 0, b);
  const raw = await reading(true, { receivables: { coverage: { tally: { basis: 'bills_not_checked' } }, groups: [] }, payables: { coverage: {}, groups: [] } }).catch((e) => [{ err: e.message }]);
  check('nor when the list could only be read from Tally\'s raw bills', raw.length === 0, raw);
  const shop = biz({ Bank: -330000 }); for (const m of ['05', '06', '07', '08', '09']) { shop.v('Sales', `2026-${m}-10`, 'Cash', [['Cash', -350000, 1], ['Sales', 350000]]); sale(shop, `2026-${m}-12`, 'Asha', 250000); receipt(shop, `2026-${m}-14`, 'Asha', 250000); }
  let took = null, sc = {}; try { took = E.monthlyReceipts(shop.ctx()); const g = vm.createContext({ Math, Number, Object, Array, isFinite, console, inr: String, clamp: (n) => Math.max(0, Math.min(100, n)) }); vm.runInContext(appJs('15-scoring.js') + ';this.f = scorePayables;', g); sc = g.f(1000000, 330000, { recvTotal: 300, recv90: 0, revenue: 600000, receipts: took }); } catch (e) { sc = { err: e.message }; }
  check('a shop paid at the counter: a month\'s takings (₹6 L) count as money coming in', took === 600000 && sc.score > 40 && sc.score < 46, [took, sc]);
  let o = {}; try { const g = vm.createContext({ Number, mgPos: POS }); const src = appJs('11-connectors.js'), at = src.indexOf('function tallyOwedNow'); vm.runInContext(src.slice(at, src.indexOf('function renderTallyTab')) + ';this.f = tallyOwedNow;', g); o = g.f(RAW); } catch (e) { o = { err: e.message }; }
  check('the Tally tab shows those same totals', o.recv === 500 && o.pay === 9000 && o.overdue === 9300, o);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
})();
