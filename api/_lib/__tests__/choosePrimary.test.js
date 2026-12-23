/** Run: node api/_lib/__tests__/choosePrimary.test.js: which books an account with two connected reads. No network. */
const { choosePrimary } = require('../dataLayer/books.js');
let pass = 0, fail = 0;
const check = (n, c, x) => { c ? (pass++, console.log('  ok  - ' + n)) : (fail++, console.log('  FAIL- ' + n + ' :: ' + JSON.stringify(x))); };
const b = (source, n, lastSync, o) => Object.assign({ source, connected: true, lastSync, vouchers: Array(n).fill({}), bills: [{}], ledgers: [] }, o);
const pick = (...x) => (choosePrimary(x) || {}).source || null;
check('a tiny company synced hours later does not replace the full books', pick(b('tally', 7, '2026-12-23T04:13:00Z'), b('zoho', 1000, '2026-12-22T21:00:00Z')) === 'zoho');
check('nor when it is listed second', pick(b('zoho', 1000, '2026-12-22T21:00:00Z'), b('tally', 7, '2026-12-23T04:13:00Z')) === 'zoho');
check('books not read for over three days give way to current ones', pick(b('zoho', 1000, '2026-12-15T00:00:00Z'), b('tally', 50, '2026-12-23T04:13:00Z')) === 'tally');
check('a book with no entries never wins, however new', pick(b('zoho', 0, '2026-12-23T04:00:00Z'), b('tally', 50, '2026-10-12T00:00:00Z')) === 'tally');
check('one set of books is always itself, however old', pick(b('tally', 3, '2026-01-01T00:00:00Z')) === 'tally');
check('a disconnected book is never read', pick(b('zoho', 1000, '2026-12-23T04:00:00Z', { connected: false }), b('tally', 7, '2026-12-01T00:00:00Z')) === 'tally');
const three = [b('tally', 10, '2026-12-23T00:00:00Z'), b('zoho', 100, '2026-12-21T00:00:00Z'), b('odoo', 1000, '2026-12-19T00:00:00Z')];
check('three books: the same answer in any order', new Set([[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]].map((o) => pick(...o.map((i) => three[i])))).size === 1);
check('none connected', choosePrimary([]) === null);
console.log(`\n${pass} passed, ${fail} failed`); if (fail) process.exit(1);
