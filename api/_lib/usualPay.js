/**
 * When is a customer's bill late, if the books hold no credit period for it? (23 Dec 2026)
 *
 * Tally gives such a bill a due date equal to its own date, so it counted as late the day after it was made. Most
 * businesses never fill the credit period in, and most of what they were told was "late" was ordinary credit.
 * Here it is late once it is older than THAT customer usually takes to pay: the middle of what they paid over the
 * last six months, weighted by amount (half their money came in faster, half slower). It moves by itself as they pay.
 *
 * Six months and the middle, not the average, because that predicted real payments best: tried against four months of
 * payments on live books, each from earlier payments only, it was off by about 6 days (a flat 45 days: 19; the bill date: 52).
 *
 * - fewer than three payment days in six months: the same figure over all customers.
 * - never more than 90 days, so a customer who keeps paying later can't make "late" disappear.
 * - a credit period set in Tally always wins. Zoho Books and Odoo carry real terms on each invoice and are left alone.
 */
const CF = require('./cashFlowModel');
const DAY = 86400000, WINDOW = 180, RECENT = 60, MIN_PAYMENTS = 3, CAP = 90;
const keyOf = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').replace(/&#(1[03]|x0?[ad]);/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const dayMs = (d) => { if (!d) return NaN; const s = String(d); return Date.parse((/^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : s.slice(0, 10)) + 'T00:00:00Z'); };
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The middle of [{ v: days, w: amount }] by amount, or null. */
function middle(samples) {
  const s = samples.filter((x) => x.w > 0).sort((a, b) => a.v - b.v), half = s.reduce((t, x) => t + x.w, 0) / 2;
  let c = 0;
  for (const x of s) { c += x.w; if (c >= half) return x.v; }
  return null;
}
const payDays = (samples) => new Set(samples.map((x) => x.at)).size;

/** { byParty: Map(key -> { name, days, own, payments, was, now }), typical }. was/now: the four months before, and the last 60 days. */
function learn(ctx) {
  const today = ctx.today.getTime(), h = CF.partyHabits(ctx, Infinity, 'debtor');
  const within = (s, from, to) => s.filter((x) => x.at >= today - from * DAY && x.at < today - to * DAY);
  const pool = within(h.pool, WINDOW, -1), typical = payDays(pool) >= MIN_PAYMENTS ? middle(pool) : null, byParty = new Map();
  for (const [k, p] of h.parties) {
    const s = within(p.samples, WINDOW, -1), n = payDays(s);
    if (n < MIN_PAYMENTS) continue;
    const late = within(s, RECENT, -1), before = within(s, WINDOW, RECENT);
    const o = { name: p.name, days: middle(s), own: true, payments: n };
    if (payDays(late) >= MIN_PAYMENTS && payDays(before) >= MIN_PAYMENTS) Object.assign(o, { was: middle(before), now: middle(late) });
    byParty.set(k, o);
  }
  return { byParty, typical };
}

const noPeriod = (b) => b.direction !== 'payable' && !b.advance && !!b.bill_date && (!b.due_date || dayMs(b.due_date) === dayMs(b.bill_date));

/** ctx.bills with those bills due when the customer usually pays (`usual_days`, `usual_own`), and ctx.usualPay. Tally only. */
function apply(ctx) {
  if (((ctx.book && ctx.book.source) || 'tally') !== 'tally') return;
  const u = learn(ctx), today = ctx.today.getTime();
  ctx.usualPay = u;
  ctx.bills = (ctx.bills || []).map((b) => {
    if (!noPeriod(b)) return b;
    const own = u.byParty.get(keyOf(b.party_name)), days = own ? own.days : u.typical, made = dayMs(b.bill_date);
    if (days == null || !Number.isFinite(made)) return b;
    const use = Math.min(CAP, Math.max(0, Math.round(days))), due = made + use * DAY;
    return Object.assign({}, b, { due_date: isoDay(due), overdue_days: Math.max(0, Math.round((today - due) / DAY)), usual_days: use, usual_own: !!own });
  });
}
/** How one customer usually pays, or null when they have too few payments to say. */
const forParty = (ctx, name) => (ctx.usualPay && ctx.usualPay.byParty.get(keyOf(name))) || null;
/** Customers taking at least ten days longer than they used to, biggest change first. */
const slowing = (ctx) => (ctx.usualPay ? [...ctx.usualPay.byParty.values()] : []).filter((p) => p.now != null && p.now - p.was >= 10).sort((a, b) => (b.now - b.was) - (a.now - a.was));

module.exports = { apply, learn, forParty, slowing, noPeriod, middle, CAP, WINDOW };
