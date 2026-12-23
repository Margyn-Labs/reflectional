/**
 * A fixed "now" for tests whose books are written with fixed dates. Without it a test written on 31 October starts
 * failing in November because its invoices have gone late, not because anything broke.
 * use('2026-10-31T06:00:00Z') before requiring the code under test. Time still moves on from there.
 */
const Real = Date;
function use(iso) {
  const shift = Real.parse(iso) - Real.now();
  class FixedDate extends Real {
    constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); }
    static now() { return Real.now() + shift; }
  }
  global.Date = FixedDate;
  return { restore() { global.Date = Real; } };
}
module.exports = { use };
