/** Run: node api/_lib/__tests__/figureCheck.test.js
 *  After every sync Margyn's figures are compared with the books (figureCheck.js, 23 Dec 2026): a clean book raises
 *  nothing, and every way a figure can go wrong is caught, held back from the customer and shown in Ops only.
 *  All names and amounts are made up. */
require('./fixedClock').use('2026-10-07T08:00:00Z');
const fs = require('fs'), path = require('path'), vm = require('vm');
const FC = require('../figureCheck'), E = require('../booksEngine'), W = require('../watchBrief'), CP = require('../cfoPack'), td = require('../tallyData'), CF = require('../cashFlowModel');
let pass = 0, fail = 0;
const check = (n, c, d) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + (d !== undefined ? ' :: ' + JSON.stringify(d).slice(0, 500) : ''))); };
const part = async (n, fn) => { console.log(n); try { await fn(); } catch (e) { check(n + ' ran', false, e.stack); } };
const NOW = new Date('2026-10-07T08:00:00Z');
const GROUPS = { Bank: 'Bank Accounts', Cash: 'Cash-in-Hand', 'City OD': 'Bank OD A/c', Asha: 'Sundry Debtors', Bina: 'Sundry Debtors', Mill: 'Sundry Creditors', Loom: 'Sundry Creditors',
  Sales: 'Sales Accounts', Purch: 'Purchase Accounts', Rent: 'Indirect Expenses', Capital: 'Capital Account' };
const OPEN = { Bank: -900000, 'City OD': 300000, Asha: -100000, Mill: 50000, Capital: 650000 };
/** A business from April to October. opts.drop: guids Margyn never received (Tally's balances still have them). */
function book(opts) {
  const o = opts || {}, V = []; let g = 0;
  const v = (type, date, party, ents) => V.push({ tally_guid: 'g' + (++g), voucher_type: type, voucher_number: String(g), date, party_name: party, is_cancelled: false,
    amount: Math.abs(ents[0][1]), entries: ents.map((e) => ({ ledger: e[0], amount: e[1], is_party: e[0] === party })) });
  for (const m of ['04', '05', '06', '07', '08', '09']) {
    v('Sales', `2026-${m}-04`, 'Asha', [['Asha', -200000], ['Sales', 200000]]);
    v('Sales', `2026-${m}-06`, 'Bina', [['Bina', -100000], ['Sales', 100000]]);
    v('Receipt', `2026-${m}-20`, 'Asha', [['Asha', 150000], ['Bank', -150000]]);
    v('Purchase', `2026-${m}-08`, 'Mill', [['Mill', 90000], ['Purch', -90000]]);
    v('Purchase', `2026-${m}-09`, 'Loom', [['Loom', 40000], ['Purch', -40000]]);
    v('Payment', `2026-${m}-22`, 'Mill', [['Mill', -80000], ['City OD', 80000]]);
    v('Payment', `2026-${m}-28`, 'Rent', [['Rent', -20000], ['Bank', 20000]]);   // rent as the entry's party, as Tally does
  }
  (o.more || (() => {}))(v);
  const m = {}; for (const x of V) for (const e of x.entries) m[e.ledger] = (m[e.ledger] || 0) + e.amount;
  const bills = [];
  for (const mth of ['04', '05', '06', '07', '08', '09']) bills.push({ direction: 'payable', party_name: 'Mill', bill_ref: 'M' + mth, bill_date: `2026-${mth}-08`, due_date: `2026-${mth}-08`, closing_balance: 10000 });
  bills.push({ direction: 'payable', party_name: 'Mill', bill_ref: 'OLD', bill_date: '2026-03-08', due_date: '2026-03-08', closing_balance: 50000 });
  return Object.assign({ connected: true, company: 'T', source: 'tally', overrides: {}, syncRuns: [], balance_convention: 'same', bills: o.bills || bills, lastSync: '2026-10-07T07:00:00Z',
    ledgers: Object.keys(GROUPS).map((n) => ({ name: n, parent: GROUPS[n], primary_group: GROUPS[n], opening_balance: OPEN[n] || 0, closing_balance: (OPEN[n] || 0) + (m[n] || 0) })),
    vouchers: V.filter((x) => !(o.drop || (() => false))(x)).sort((a, b) => (a.date < b.date ? -1 : 1)) }, o.book || {});
}
const read = (o) => Object.assign(E.prepare(book(o), { now: NOW }), { source: 'tally', source_name: 'Tally' });
const bad = (r) => r.checks.filter((c) => c.ok === false).map((c) => c.key);
const RUPEES = /₹|\d{3}/;

(async () => {
await part('A clean book raises nothing', () => {
  const c = read(), r = FC.check(c);
  check('nothing held, nothing differs', r.ok === true && !r.held.length && !bad(r).length, r.checks.filter((x) => x.ok !== true));
  check('and the figures really were compared', ['balance_cash', 'balance_receivables', 'balance_payables', 'sales', 'profit', 'entries_cash', 'entries_receivables', 'entries_payables', 'entries_sales', 'entries_profit', 'cash_flow_ties', 'months_add_up'].every((k) => (r.checks.find((x) => x.key === k) || {}).ok === true), r.checks.map((x) => [x.key, x.ok]));
  check('no opening difference reported', !r.books_notes.length, r.books_notes);
  const a = { x: 1 };
  check('answers are untouched', FC.label('money_owed', {}, a, c) === a && !FC.publicView(c).held.length);
  check('what synced rows can\'t prove is named', FC.NOT_PROVABLE.length === 3);
});

await part('Wrong figures the check itself brought to light', () => {
  const c = read();
  check('rent paid straight from the bank is a cost, though Tally makes it the entry\'s party: profit ₹9 L', Math.abs(c.analytics.period.net_profit_pre_stock - 900000) < 1, c.analytics.period.net_profit_pre_stock);
  const x = E.breakdown(c, { measure: 'expenses', by: 'ledger', period: 'this_fy' }).rows || [];
  check('and is in the expense list', x.some((r) => r.name === 'Rent' && r.amount === E.inr(120000)), x);
  const pay = E.billRows(c, 'payable'), of = (n) => pay.filter((b) => b.party === n).reduce((t, b) => t + b.amount, 0);
  check('a supplier with no bill references is still owed: ₹2.4 L', Math.abs(of('Loom') - 240000) < 1, pay);
  check('a supplier whose bills agree keeps them, due dates and all', pay.filter((b) => b.party === 'Mill').length === 7 && pay.some((b) => b.ref === 'OLD'), pay.filter((b) => b.party === 'Mill'));
  check('the total is every supplier\'s ledger: ₹3.5 L', Math.abs(c.analytics.working_capital.payables - 350000) < 1, c.analytics.working_capital.payables);
});

await part('Every kind of wrong figure is caught and held', () => {
  const spoil = (fn) => { const c = read(); fn(c.analytics, c); return FC.check(c); };
  const cases = [
    ['bank and cash out by ₹5,000', 'cash', (an) => { an.cash = Object.assign({}, an.cash, { total: (an.cash ? an.cash.total : 0) + 5000 }); }],
    ['customers out by ₹2', 'receivables', (an) => { an.working_capital.receivables += 2; }],
    ['suppliers out by ₹2', 'payables', (an) => { an.working_capital.payables -= 2; }],
    ['sales out by ₹1,000', 'sales', (an) => { an.period.net_sales += 1000; }],
    ['profit out by ₹1,000', 'profit', (an) => { an.period.net_profit_pre_stock -= 1000; }],
    ['one month out by ₹500', 'sales', (an) => { an.pnl[2].net_sales += 500; }],
    ['a customer missing from the list but in the total', 'receivables', (an, c) => { c.bills = c.bills.filter((b) => b.party_name !== 'Bina'); }]
  ];
  for (const [n, fig, fn] of cases) { const r = spoil(fn); check(`${n}: ${fig} is held, nothing else`, r.held.join() === fig && r.ok === false, [r.held, bad(r)]); }
});

await part('Entries that never arrived', () => {
  let r = FC.check(read({ drop: (x) => x.voucher_type === 'Receipt' && x.date === '2026-08-20' }));
  check('a missing receipt: money in and out is held; the balances shown are Tally\'s own', r.held.join() === 'cash_flow' && bad(r).includes('entries_cash') && bad(r).includes('entries_receivables'), [r.held, bad(r)]);
  r = FC.check(read({ drop: (x) => x.voucher_type === 'Sales' && x.date === '2026-07-06' }));
  check('a missing invoice: sales and profit are held', r.held.includes('sales') && r.held.includes('profit'), [r.held, bad(r)]);
  r = FC.check(read({ drop: (x) => x.voucher_type === 'Receipt' && x.date === '2026-09-20', book: { diagnostics: { received_at: '2026-10-07T06:00:00Z' } } }));
  check('while a sync is still arriving the balances wait too', r.held.includes('cash') && r.held.includes('receivables'), r.held);
  const names = book(); names.ledgers.forEach((l) => { l.closing_balance = null; l.opening_balance = null; });
  r = FC.check(E.prepare(names, { now: NOW }));
  check('no balances sent: said to be uncompared, never passed', r.ok === false || r.checks.some((c) => c.ok === null && c.key === 'balance_receivables'), r.checks);
  const lost = book(); lost.ledgers = lost.ledgers.filter((l) => l.name !== 'Loom');
  check('an account left out of the sync: the accounts no longer net off', bad(FC.check(E.prepare(lost, { now: NOW }))).includes('trial_balance'));
  // Tally's own Profit & Loss: ₹9 L, plus ₹30,000 more stock than in April.
  const pl = (amt, fix) => { const b = book(); b.ledgers.push({ name: 'Profit & Loss A/c', parent: 'Primary', opening_balance: 0, closing_balance: amt }, { name: 'Stock', parent: 'Stock-in-Hand', opening_balance: -100000, closing_balance: -130000 }); if (fix) fix(b); return FC.check(E.prepare(b, { now: NOW })); };
  const good = pl(930000);
  check('profit agrees with Tally\'s own Profit & Loss, stock change allowed for', (good.checks.find((x) => x.key === 'tally_profit') || {}).ok === true && !bad(good).length, good.checks.filter((x) => x.ok !== true));
  check('a rupee-level difference from Tally\'s own Profit & Loss holds profit', pl(930100).held.join() === 'profit', pl(930100).held);
  check('an account sorted into the wrong place is caught by it', pl(930000, (b) => { const l = b.ledgers.find((x) => x.name === 'Rent'); l.parent = 'Suspense A/c'; l.primary_group = 'Suspense A/c'; }).held.includes('profit'));
  const cnt = (n) => bad(FC.check(read({ book: { diagnostics: { ledgers: { received: 11 }, vouchers: { months: { '2026-05': { tally: n } } } } } })));
  check('a month with fewer entries than Tally counted is reported; one with all of them isn\'t', cnt(8).includes('entry_count') && !cnt(7).length && !cnt(6).length, [cnt(8), cnt(7)]);
  check('fewer accounts than Tally sent is reported', bad(FC.check(read({ book: { diagnostics: { ledgers: { received: 12 } } } }))).includes('account_count'));
  const one = book(); one.vouchers[3].entries[0].amount += 700;
  check('an entry whose two sides differ is reported', bad(FC.check(E.prepare(one, { now: NOW }))).includes('entries_balance'));
  const op = book(); op.ledgers.find((l) => l.name === 'Capital').opening_balance += 5000; op.ledgers.find((l) => l.name === 'Capital').closing_balance += 5000;
  r = FC.check(E.prepare(op, { now: NOW }));
  check('openings that don\'t net to zero in Tally are the books\' own matter: noted, nothing held', !r.held.length && /5,000/.test(r.books_notes.join()), r);
});

await part('What the customer is told: never the difference', () => {
  const c = read(); c.analytics.working_capital.receivables += 77777;
  const a = FC.label('money_owed', { direction: 'receivable' }, { total: 'x' }, c), b = FC.label('money_owed', { direction: 'payable' }, { total: 'x' }, c), s = FC.label('cash_and_loans', {}, { total: 'x' }, c);
  check('an answer about customers says it isn\'t confirmed', /what customers owe/.test(a.not_confirmed_yet || '') && !RUPEES.test(a.not_confirmed_yet), a);
  check('answers about suppliers and cash are unchanged', !b.not_confirmed_yet && !s.not_confirmed_yet, [b, s]);
  check('the app gets the name of the figure only', JSON.stringify(FC.publicView(c)) === JSON.stringify({ held: [{ figure: 'receivables', label: 'what customers owe' }] }), FC.publicView(c));
});

await part('WhatsApp updates', () => {
  const ok = read(), good = W.snapshot(ok, null, NOW, null), t0 = W.morning(ok, null, good, null, [], null, {});
  check('a clean morning gives every figure as before', !good.held && /Customers owe you ₹/.test(t0.text) && /You owe suppliers ₹/.test(t0.text) && !/matching/.test(t0.text), t0.text);
  const c = read(); c.analytics.working_capital.receivables += 40000;
  const snap = W.snapshot(c, null, NOW, null), m = W.morning(c, null, snap, null, [], null, {});
  check('customers\' figure left out, and said why', !/Customers owe you/.test(m.text) && /still matching what customers owe/.test(m.text) && !/customers owe ₹/.test(m.headline), [m.text, m.headline]);
  check('suppliers and cash still given', /You owe suppliers ₹/.test(m.text) && /Bank and cash ₹/.test(m.text), m.text);
  check('a point about late customers waits; one about a duplicate doesn\'t', W.confirmed(snap, [{ kind: 'late' }, { kind: 'duplicate' }]).map((x) => x.kind).join() === 'duplicate');
  const p = W.pulse(c, null, snap, null, good, [], {});
  check('a midday update waits', p.send === false && /matching/.test(p.reason), p);
  const e = W.evening(c, null, snap, good, [], [], [], {});
  check('the evening says so too', /still matching what customers owe/.test(e.text), e.text);
  const gap = read({ drop: (x) => x.voucher_type === 'Receipt' && x.date === '2026-05-20' });
  check('an old missing entry doesn\'t silence the updates', !W.snapshot(gap, null, NOW, null).held);
});

await part('The monthly report by email waits', async () => {
  const sent = [], profile = { id: 'u', company_name: 'T', preferences: { cfo_pack: { enabled: true, day: 1, recipients: [{ email: 'ca@example.com' }] } } };
  const deps = (ctx) => ({ now: NOW, contextFor: async () => ({ ctx }), insertRows: async () => [], fetch: async (u, o) => { sent.push(o); return { ok: true, status: 200, json: async () => ({ id: '1' }), text: async () => '{}' }; },
    selectRows: async (t) => (t === 'profiles' ? [profile] : t === 'snapshots' ? [{ created_at: '2026-09-30T10:00:00Z', cash: 1, revenue: 1, net_profit: 1, recv_total: 1 }] : []) });
  const key = process.env.RESEND_API_KEY; process.env.RESEND_API_KEY = 'test';
  const c = read(); c.analytics.period.net_sales += 9000;
  const r = await CP.runCron(deps(c));
  check('not sent while sales don\'t agree', r.sent === 0 && r.skipped.some((s) => /not confirmed/.test(s.reason)) && !sent.length, r);
  const r2 = await CP.runCron(deps(read()));
  check('sent when they do', r2.sent === 1, r2);
  if (key === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = key;
});

await part('Kept after a sync, for Ops only', async () => {
  const store = {}, was = [td.readSaved, td.writeSaved];
  td.readSaved = async (p) => store[p] || null; td.writeSaved = async (p, v) => { store[p] = JSON.parse(JSON.stringify(v)); };
  const c = read(); c.analytics.working_capital.payables += 1234;
  await FC.record('a1', c, { now: '2026-10-07T08:00:00Z' });
  const c2 = read(); c2.analytics.working_capital.payables += 1234;
  await FC.record('a1', c2, { now: '2026-10-07T11:00:00Z' });
  await FC.record('a2', read(), { now: NOW });
  const o = await FC.forOps(['a2', 'a3', 'a1']);
  check('the account that differs comes first, with both figures and the difference', o[0].user_id === 'a1' && o[0].state === 'differs' && o[0].differs.some((d) => d.what === 'what you owe' && d.diff === 1234), o[0]);
  check('and since when', o[0].differs[0].since === '2026-10-07T08:00:00.000Z', o[0].differs[0]);
  check('one never checked says so; a clean one agrees', o[1].state === 'waiting' && o[2].state === 'agrees' && o[2].agreed >= 14, o.slice(1));
  await FC.record('a1', read(), { now: '2026-10-07T14:00:00Z' });
  check('it clears itself once the figures agree', (await FC.forOps(['a1']))[0].state === 'agrees');
  [td.readSaved, td.writeSaved] = was;
  const K = Symbol.for('@vercel/request-context'), old = globalThis[K]; let ran = 0; const kept = [];
  check('without a way to run behind the answer it doesn\'t start', FC.inBackground(async () => { ran++; }) === false && ran === 0);
  globalThis[K] = { get: () => ({ waitUntil: (p) => kept.push(p) }) };
  check('with one, the sync\'s answer isn\'t held up', FC.inBackground(async () => { ran++; }) === true && kept.length === 1 && ran === 1);
  if (old === undefined) delete globalThis[K]; else globalThis[K] = old;
  const src = fs.readFileSync(path.join(__dirname, '../../tally.js'), 'utf8');
  check('the agent\'s last report of each sync starts it', /afterSync\(inst\.user_id\)/.test(src.slice(src.indexOf('async function handleHealth'), src.indexOf('const agentDirective') > 0 ? undefined : src.length)));
});

await part('Receivables, and payment reminders, wait', async () => {
  const was = td.loadTallyBook; let b = book({ drop: (x) => x.voucher_type === 'Receipt' && x.date === '2026-09-20', book: { diagnostics: { received_at: '2026-10-07T06:00:00Z' } } });
  td.loadTallyBook = async () => b;
  delete require.cache[require.resolve('../moneyModel')];
  const err = console.error; console.error = () => {};
  const M = require('../moneyModel');
  let p = await M.positionForAccount('u', { now: NOW });
  check('the list says its total isn\'t confirmed yet', p.receivables.coverage.tally.not_confirmed === true && p.payables.coverage.tally.not_confirmed !== true, p.receivables.coverage);
  b = book(); p = await M.positionForAccount('u', { now: NOW });
  check('and says nothing when it is', p.receivables.coverage.tally.not_confirmed === undefined, p.receivables.coverage);
  console.error = err; td.loadTallyBook = was; delete require.cache[require.resolve('../moneyModel')];
  const wa = fs.readFileSync(path.join(__dirname, '../../whatsapp.js'), 'utf8');
  check('reminders leave such a list alone', /unchecked = tc\.basis === 'bills_not_checked' \|\| !!tc\.not_confirmed/.test(wa));
});

await part('Zoho Books and Odoo', () => {
  const z = () => { const b = book(); b.source = 'zoho'; b.source_name = 'Zoho Books'; b.bills = [{ direction: 'receivable', party_name: 'Asha', bill_ref: 'I1', bill_date: '2026-09-04', due_date: '2026-10-04', closing_balance: 400000 }, { direction: 'receivable', party_name: 'Bina', bill_ref: 'I2', bill_date: '2026-09-06', due_date: '2026-10-06', closing_balance: 600000 },
    { direction: 'payable', party_name: 'Mill', bill_ref: 'B1', bill_date: '2026-09-08', due_date: '2026-10-08', closing_balance: 110000 }]; return Object.assign(E.prepare(b, { now: NOW }), { source: 'zoho', source_name: 'Zoho Books' }); };
  const r = FC.check(z());
  check('open invoices and bills agree: nothing held', !r.held.length && r.checks.some((x) => x.key === 'documents_receivables' && x.ok), r.checks.filter((x) => x.ok !== true));
  const c = z(); c.analytics.working_capital.receivables -= 100; c.analytics.period.net_sales += 100;
  check('a difference is caught the same way', FC.check(c).held.sort().join() === 'receivables,sales', FC.check(c).held);
});

await part('In the app and in Ops', () => {
  const pages = fs.readFileSync(path.join(__dirname, '../../../app/js/19-pages.js'), 'utf8');
  const code = pages.slice(pages.indexOf('const MG_HELD_PAGES'), pages.indexOf('function mgPageHead('));
  const run = (held, o) => vm.runInNewContext(code + ';mgHeldNote(o)', { mgMar: { figures_held: held }, escapeHtml: (s) => s, o });
  const H = [{ figure: 'receivables', label: 'what customers owe' }];
  check('Receivables, Home and Margin say it; Payables and Channel health don\'t', /what customers owe/.test(run(H, { title: 'Receivables' })) && !!run(H, { title: 'Hi', group: 'Overview' }) && !!run(H, { title: 'Margin' }) && run(H, { title: 'Payables' }) === '' && run(H, { title: 'Channel health', group: 'Admin' }) === '');
  check('nothing on any page when all agree', run([], { title: 'Receivables' }) === '');
  const ops = fs.readFileSync(path.join(__dirname, '../../../ops.html'), 'utf8');
  const oc = ops.slice(ops.indexOf('let figures = null'), ops.indexOf('async function loadWatchLog'));
  const html = vm.runInNewContext(oc + ';figures = d; figuresHtml()', { escapeHtml: (s) => s, fmtDate: (s) => s, d: { not_provable: ['x'], accounts: [{ label: 'Co', state: 'differs', agreed: 9, at: 't', differs: [{ what: 'what you owe', margyn: 101234, books: 100000, diff: 1234, note: 'n' }], not_compared: [], books_notes: [] }] } });
  check('Ops shows the account, both figures and the difference', /Doesn’t match/.test(html) && /₹1,01,234/.test(html) && /out by ₹1,234/.test(html), html);
});
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
