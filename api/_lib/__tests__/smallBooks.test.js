/**
 * Run: node api/_lib/__tests__/smallBooks.test.js
 * A new customer's books with only a bill or two. Tally's bill signs can't be judged from so few, so the bills are put
 * on the right side one party at a time; the totals must follow the list. Made-up entries, no network.
 */
const E = require('../booksEngine'), FC = require('../figureCheck');
const NOW = new Date('2026-12-23T13:30:00Z'), AT = '2026-12-23T04:13:00Z';
let pass = 0, fail = 0, id = 0;
const check = (n, c, x) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + (x === undefined ? '' : ' :: ' + JSON.stringify(x)))); };
const v = (type, date, dr, cr, amt) => ({ tally_guid: 'g' + (++id), voucher_number: String(id), voucher_type: type, voucher_base: type, date, party_name: /Shop|Mill/.test(dr) ? dr : cr, amount: amt, is_cancelled: false, synced_at: AT, entries: [{ ledger: dr, amount: -amt }, { ledger: cr, amount: amt }] });
const G = { Shop: 'Sundry Debtors', 'Shop Two': 'Sundry Debtors', Mill: 'Sundry Creditors', Bank: 'Bank Accounts', Sales: 'Sales Accounts', Purchase: 'Purchase Accounts' };
function read(vouchers, bills) {
  const move = {}; for (const x of vouchers) for (const e of x.entries) move[e.ledger] = (move[e.ledger] || 0) + e.amount;
  const ledgers = Object.keys(G).map((n) => ({ name: n, parent: G[n], primary_group: G[n], opening_balance: 0, closing_balance: move[n] || 0, synced_at: AT }));
  const ctx = E.prepare({ source: 'tally', company: 'Small Co', lastSync: AT, overrides: {}, vouchers, ledgers, bills }, { now: NOW });
  return { ctx, wc: ctx.analytics.working_capital, bad: FC.check(ctx).checks.filter((c) => c.ok === false).map((c) => c.key) };
}
const bill = (party, direction, amt, date) => ({ party_name: party, direction, closing_balance: direction === 'payable' ? -amt : amt, bill_ref: 'B-' + party, bill_date: date, due_date: date, overdue_days: 1 });
const books = [v('Sales', '2026-10-02', 'Shop', 'Sales', 5000), v('Sales', '2026-10-05', 'Shop Two', 'Sales', 2000), v('Receipt', '2026-10-20', 'Bank', 'Shop Two', 2000), v('Purchase', '2026-10-03', 'Purchase', 'Mill', 3000)];

console.log('customer bill read on the wrong side, too few bills to judge by');
let r = read(books, [bill('Shop', 'payable', 5000, '2026-10-02')]);
check('the total is what the list says', r.wc.receivables === 5000, r.wc.receivables);
check('the automatic check agrees with the books', !r.bad.includes('balance_receivables') && !r.bad.includes('owed_list_recv'), r.bad);
check('who owes it is named', (r.ctx.analytics.customers || []).some((c) => /shop$/i.test(c.party) && c.outstanding === 5000), r.ctx.analytics.customers);

console.log('customer and supplier bills both on the wrong side');
r = read(books, [bill('Shop', 'payable', 5000, '2026-10-02'), bill('Mill', 'receivable', 3000, '2026-10-03')]);
check('owed to you', r.wc.receivables === 5000, r.wc.receivables);
check('you owe', r.wc.payables === 3000, r.wc.payables);
check('nothing is held', !r.bad.some((k) => /receivables|payables|owed_list/.test(k)), r.bad);

console.log('bills on the right side are left as they are');
r = read(books, [bill('Shop', 'receivable', 5000, '2026-10-02'), bill('Mill', 'payable', 3000, '2026-10-03')]);
check('same totals', r.wc.receivables === 5000 && r.wc.payables === 3000 && !r.bad.length, [r.wc.receivables, r.wc.payables, r.bad]);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
