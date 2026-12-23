/**
 * Shared formatting of the rich Margyn context object — built client-side
 * by buildMargynContext() in app.html — into plain-English text blocks for
 * an Anthropic prompt.
 *
 * Used by both api/ask-margyn.js (the chat) and api/generate-briefing.js
 * (the Executive Briefing card) so the two features describe the same
 * underlying data the same way instead of drifting apart. Before this,
 * ask-margyn.js had its own inline copy of this formatting and
 * generate-briefing.js didn't exist at all — the briefing endpoint was
 * still on an older { vitals, pulseScore, companyName } contract nothing
 * calls anymore. See the client's runBriefingGeneration()/buildMargynContext().
 *
 * PROVENANCE DISCIPLINE (2026-09-03): the receivables/payables picture has
 * two completely separate origins and they must never be blended:
 *   - Zoho Books  → `context.booksVitals`  (connector-synced, invoice/bill level)
 *   - Quick Ledger → `context.receivablesPayables` (SELF-ENTERED — typed in the
 *     app or uploaded via the CSV template; never from a connector)
 * They are rendered as two labelled blocks below, and when they disagree the
 * caller passes `context.sourceDivergence` which is surfaced at the top.
 *
 * ESM (export, not module.exports) to match ask-margyn.js and
 * generate-briefing.js, which both use `import`/`export default`.
 */

export function formatMargynContext(context) {
  const ctx = context || {};
  const companyName = ctx.companyName || 'this business';
  const pulseScore = (ctx.pulseScore === 0 || ctx.pulseScore) ? ctx.pulseScore : 'not yet calculated';
  const pulseTrend = ctx.pulseScoreTrend ? ` (${ctx.pulseScoreTrend})` : '';
  const vitals = Array.isArray(ctx.vitals) ? ctx.vitals : [];
  const payments = ctx.payments || null;
  const paymentsSource = ctx.paymentsSource || null; // 'razorpay_live' | 'manual' | null
  const shopify = Array.isArray(ctx.shopify) ? ctx.shopify : null;
  const rp = ctx.receivablesPayables || null;        // SELF-ENTERED Quick Ledger
  const books = ctx.booksVitals || null;             // Zoho Books connector vitals
  const recon = ctx.reconciliation || null;
  const connectors = ctx.connectors || {};
  const provenance = ctx.dataProvenance || null;
  const razorpayLive = ctx.razorpayLive || null;
  const pnl = ctx.pnl || null;
  const snapshotSource = (provenance && provenance.source) || null;

  // Lakh and crore, written out: a model read "₹1,32,04,000" as ₹1.3 L. Same words as _lib/booksEngine.js.
  const inr = (n) => {
    const v = Math.round(Number(n) || 0), a = Math.abs(v), sg = v < 0 ? '-' : '';
    const t = (x) => (x.includes('.') ? x.replace(/\.?0+$/, '') : x);
    if (a >= 1e7) return sg + '₹' + t((a / 1e7).toFixed(2)) + ' Cr';
    if (a >= 1e5) return sg + '₹' + t((a / 1e5).toFixed(a >= 1e6 ? 1 : 2)) + ' L';
    return sg + '₹' + a.toLocaleString('en-IN');
  };

  // Negative cash gives a negative runway, stored as e.g. "-0.0 months",
  // which a voice reads out as "minus zero months". Say what it means.
  const vitalValue = (val) => /^-\s*\d+(\.\d+)?\s*months?$/i.test(String(val || '').trim())
    ? 'below zero (the balance behind it is negative, so there is no runway)' : val;
  const vitalsLines = vitals.length
    ? vitals.map((v) => `- ${v.label}: ${vitalValue(v.value)} (score ${v.score}/100)${v.trend ? ' — trend: ' + v.trend : ' — no prior snapshot to compare yet'}`).join('\n')
    : 'No vitals calculated yet for this business — no data has been synced or uploaded.';

  let pnlBlock = 'No P&L figures recorded yet.';
  if (pnl) {
    pnlBlock = [
      `Revenue: ₹${pnl.revenue.toLocaleString('en-IN')}${pnl.revenueTrend ? ' (' + pnl.revenueTrend + ')' : ''}`,
      `Net profit: ₹${pnl.netProfit.toLocaleString('en-IN')}${pnl.netProfitTrend ? ' (' + pnl.netProfitTrend + ')' : ''}`,
      `Total spend/burn: ₹${pnl.burn.toLocaleString('en-IN')}`,
      `Cash on hand: ₹${pnl.cash.toLocaleString('en-IN')}`,
      `GST payable: ₹${pnl.gstPayable.toLocaleString('en-IN')}, ITC unclaimed: ₹${pnl.gstLeak.toLocaleString('en-IN')}`
    ].join('\n');
  }

  // ---- Payments block: label by real provenance, not by connection state ----
  let paymentsHeader = 'Payments data';
  if (paymentsSource === 'razorpay_live') {
    paymentsHeader = 'Razorpay payments (LIVE — synced from Razorpay each night, not typed by hand)';
  } else if (payments) {
    paymentsHeader = 'Payments figures (SELF-ENTERED — Quick Manual Entry or a "Razorpay Settlements" sheet uploaded by hand, NOT a live Razorpay sync)';
  } else {
    paymentsHeader = 'Payments data (none — Razorpay not connected and nothing uploaded)';
  }
  let paymentsBlock = 'Not connected / no payments data uploaded yet.';
  if (payments) {
    paymentsBlock = [
      `Gross processed: ₹${payments.grossProcessed}${payments.grossTrend ? ' (' + payments.grossTrend + ')' : ''}`,
      `Net settled: ₹${payments.netSettled}`,
      `MDR: ${payments.mdrPct}%${payments.mdrTrend ? ' (' + payments.mdrTrend + ')' : ''}`,
      `Failed transaction rate: ${payments.failRatePct}%${payments.failRateTrend ? ' (' + payments.failRateTrend + ')' : ''}`,
      `Settlement lag: ${payments.settlementLagDays} days${payments.lagTrend ? ' (' + payments.lagTrend + ')' : ''}`,
      `Top payment method: ${payments.topPaymentMethod}`
    ].join('\n');
  }

  let shopifyBlock = 'Not connected / no Shopify data uploaded yet.';
  if (shopify && shopify.length) {
    const suffix = (snapshotSource === 'upload') ? ' (from a manual workbook upload, not the Shopify connector)' : '';
    shopifyBlock = shopify.map((r) => `- ${r.label}: ${r.value}${r.trend ? ' (' + r.trend + ')' : ''}`).join('\n') + (suffix ? '\n' + suffix : '');
  }

  let razorpayLiveBlock = 'No real per-transaction Razorpay data yet — either Razorpay isn\'t connected, or fewer than 4 transactions have synced so far. Do not estimate an average transaction value from anything else (like Shopify order counts) — say plainly you don\'t have real transaction-level data yet.';
  if (razorpayLive) {
    razorpayLiveBlock = [
      `Real transactions synced: ${razorpayLive.txnCount}`,
      razorpayLive.avgTicket !== null ? `Average transaction value: ₹${Math.round(razorpayLive.avgTicket)}${razorpayLive.avgTicketTrendPct !== null ? ' (' + (razorpayLive.avgTicketTrendPct >= 0 ? '+' : '') + razorpayLive.avgTicketTrendPct.toFixed(1) + '% vs the earlier half of the synced window)' : ''}` : null,
      razorpayLive.failRate !== null ? `Failed-payment rate: ${razorpayLive.failRate.toFixed(1)}%${razorpayLive.failRateTrendPct !== null ? ' (' + (razorpayLive.failRateTrendPct >= 0 ? '+' : '') + razorpayLive.failRateTrendPct.toFixed(1) + '%)' : ''}` : null,
      razorpayLive.refundRate !== null ? `Refund rate: ${razorpayLive.refundRate.toFixed(1)}% of captured payments` : null,
      razorpayLive.topMethod ? `Top payment method: ${razorpayLive.topMethod}` : null,
      razorpayLive.avgSettlementLagDays !== null ? `Average settlement lag: ${razorpayLive.avgSettlementLagDays.toFixed(1)} days` : null
    ].filter(Boolean).join('\n');
  }

  // ---- Zoho Books block (connector-synced) ----
  let booksBlock;
  if (!connectors.zoho) {
    booksBlock = 'Zoho Books is not connected. There is no connector-sourced view of receivables, payables, GST or true margin — only the self-entered figures below.';
  } else if (!books) {
    booksBlock = 'Zoho Books is connected but its first sync/backfill has not produced vitals yet.';
  } else {
    const r = books.receivables || {}, p = books.payables || {}, c = books.cash_position || {};
    const g = books.gst_leakage || {}, m = books.net_margin || {}, w = books.working_capital_runway || {};
    const lines = [];
    if (r.total != null) lines.push(`Receivables outstanding: ${inr(r.total)}${r.days_90_plus != null ? ' (' + inr(r.days_90_plus) + ' over 90 days)' : ''}`);
    if (p.total != null) lines.push(`Payables outstanding: ${inr(p.total)}${p.overdue != null ? ' (' + inr(p.overdue) + ' overdue' + (p.due_this_week != null ? ', ' + inr(p.due_this_week) + ' due this week' : '') + ')' : ''}`);
    if (c.bank_data_available === false) {
      lines.push('Cash position: not available (Zoho plan without a bank feed)');
    } else if (c.zoho_reported_balance != null) {
      lines.push(`Cash position (per books): ${inr(c.zoho_reported_balance)}${c.divergence_pct != null ? ' — ' + Number(c.divergence_pct).toFixed(0) + '% divergence vs 90d gateway settlements' : ''}`);
    }
    // GSTR-2B is fail-closed (api/_lib/gstr2bGate.js): a missing figure is
    // "not available", never ₹0 — the model must not tell the owner nothing is at risk.
    if (books.gstr2b && books.gstr2b.available === false) lines.push(`ITC at risk: not available (${books.gstr2b.message || 'GSTR-2B not read yet'}). Do not state or imply a figure, including zero.`);
    else if (g.total_leakage == null || !isFinite(Number(g.total_leakage))) lines.push('ITC at risk: not available. Do not state or imply a figure, including zero.');
    else lines.push(`ITC at risk: ${inr(g.total_leakage)}${g.leakage_pct != null ? ' (' + Number(g.leakage_pct).toFixed(0) + '% of claimed ITC' + (g.filing_period ? ', period ' + g.filing_period : '') + ')' : ''}`);
    // One month only: the Pulse vitals above carry the net margin and working-capital runway to quote. A second
    // runway in days (1,247 beside 42.8 months) had Margyn quoting both (1 Nov 2026).
    if (m.net_margin_pct != null) lines.push(`Net margin for ${m.period || 'the last closed month'} alone (from books COGS/opex): ${Number(m.net_margin_pct).toFixed(1)}%. For "my net margin" quote the Net Margin vital above.`);
    if (Array.isArray(books.top_overdue_customers) && books.top_overdue_customers.length) {
      lines.push('Largest single overdue invoices (not every overdue customer): ' + books.top_overdue_customers.slice(0, 5).map((x) => `${x.customer_name || 'Unnamed'} ${inr(x.balance)} (${x.days_overdue}d, inv ${x.invoice_number || '—'})`).join('; '));
    }
    if (Array.isArray(books.flags) && books.flags.length) lines.push('Flags: ' + books.flags.join(', '));
    booksBlock = lines.length ? lines.join('\n') : 'Zoho Books connected but returned no material figures on the last sync.';
  }

  // ---- Tally block (connector-synced, but SIGNAL-tier — one source) ----
  // ctx.tally is the api/tally.js?action=summary payload. Tally is "Books" the
  // same way Zoho is, but it is a single independently-operated source, so its
  // figures are Signal, never Verified, and must NEVER be blended with Zoho's
  // books figures or the self-entered Quick Ledger below.
  const tally = ctx.tally || null;
  let tallyBlock;
  if (!connectors.tally) {
    tallyBlock = 'Tally is not connected. No desktop-agent view of ledgers, vouchers or bill-wise outstanding.';
  } else if (!tally) {
    tallyBlock = 'Tally is connected. Its summary is not in this message (the app may still be loading it), so never say Tally has not synced: call the books tools, which read the synced entries directly and say so themselves if nothing has arrived.';
  } else {
    const tb = tally.bills || {}, tv = tally.vouchers || {};
    const lines = [];
    lines.push(`Source: TallyPrime desktop agent${tally.company_name ? ' (company ' + tally.company_name + ')' : ''}${tally.as_of ? ', last sync ' + new Date(tally.as_of).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : ''}. One source (the business's own books). Every entry is readable with the books tools.`);
    if (tb.receivable_total != null) lines.push(`Bill-wise receivables outstanding (per Tally): ${inr(tb.receivable_total)}`);
    if (tb.payable_total != null) lines.push(`Bill-wise payables outstanding (per Tally): ${inr(tb.payable_total)}. Tally's bill list only; for what is owed, use money_owed.${tb.overdue_total ? ' Past due across customers\' and suppliers\' bills together: ' + inr(tb.overdue_total) + '.' : ''}`);
    if (tv.count != null) {
      const byType = tv.by_type || {};
      const typeStr = Object.keys(byType).map((k) => `${byType[k]} ${k}`).join(', ');
      lines.push(`Vouchers synced: ${tv.count}${typeStr ? ' (' + typeStr + ')' : ''}. In the LAST 30 DAYS ONLY (including GST): sales ${inr(tv.sales_30d || 0)}, receipts ${inr(tv.receipts_30d || 0)}. These are not year-to-date figures; for any other period call books_summary.`);
    }
    if (tally.ledgers && tally.ledgers.count != null) lines.push(`${tally.ledgers.count} ledger balances synced.`);
    // Margin analytics (api/_lib/tallyAnalytics.js). Figures and headlines are computed server-side; quote, never recompute.
    const tm = ctx.tallyMargin || null;
    if (tm) {
      const pc = (n) => (n == null ? 'n/a' : `${Number(n).toFixed(1)}%`);
      const p = tm.period || {};
      lines.push(`SALES THIS FINANCIAL YEAR SO FAR, before GST: ${inr(p.net_sales || 0)} (${p.from || '?'} to ${p.to || '?'}). Use books_summary for any other period.`);
      lines.push(`Margin (from Tally books): net sales ${inr(p.net_sales || 0)} for ${p.from || '?'} to ${p.to || '?'}; gross margin before stock movement ${pc(p.gross_margin_pct_pre_stock)}${p.gross_margin_pct_after_stock != null ? ', after stock movement ' + pc(p.gross_margin_pct_after_stock) + ' (indicative)' : ''}; returns ${pc(tm.returns_pct)} of gross sales${tm.dso_days != null ? '; customers take about ' + Math.round(tm.dso_days) + ' days to pay' : ''}.`);
      (tm.headlines || []).forEach((h) => lines.push(`- ${h}`));
      lines.push('Margin-page sales are before GST; the Tally tab\'s sales figures include GST, so they will differ. Say which one you mean.');
      if (tm.confidence) lines.push(`Margin confidence: ${tm.confidence}.${(tm.caveats || []).length ? ' Caveats: ' + tm.caveats.join(' ') : ''}${tm.open_questions ? ' ' + tm.open_questions + ' ledger question(s) are waiting for the user on the Margin page.' : ''}`);
      if (!tm.items_available) lines.push('Item-level margin is not available yet (Tally item lines not synced); do not guess per-product margins.');
      else lines.push('Item lines are synced: for product margins call the products tool.');
      if (tm.overdraft) lines.push('The business runs on a bank overdraft. The cash forecast counts bank balances only and Margyn does not know the overdraft limit, so a forecast dip below zero or below the floor is NOT running out of money: say the overdraft covers it up to its limit (borrowing_history has the limit and headroom if the owner entered it). cash_and_loans has the overdraft owed and the interest paid; borrowing_history has how it moved, its peak, the limit used when the owner entered one, and what it costs.');
      if (Array.isArray(tm.top_findings) && tm.top_findings.length) lines.push('What Margyn found in the books (biggest first): ' + tm.top_findings.join(' | '));
    }
    tallyBlock = lines.join('\n');
  }

  // ---- Quick Ledger block (SELF-ENTERED) ----
  let ledgerBlock = 'No self-entered receivables/payables.';
  if (rp) {
    ledgerBlock = `Total outstanding receivables: ${inr(rp.totalOutstandingReceivables)} (${inr(rp.receivablesOver90d)} over 90 days)\nPayables due in next 30 days: ${inr(rp.payablesDueNext30d)}`;
    if (rp.topReceivables && rp.topReceivables.length) {
      ledgerBlock += `\nLargest open receivables: ${rp.topReceivables.map((r) => `${r.party} ${inr(r.amount)} (${r.overdueDays}d overdue)`).join('; ')}`;
    }
    if (rp.topPayables && rp.topPayables.length) {
      ledgerBlock += `\nLargest open payables: ${rp.topPayables.map((p) => `${p.party} ${inr(p.amount)} (due in ${p.dueInDays}d)`).join('; ')}`;
    }
  }

  // ---- Cross-source ledger (all three receivables/payables origins side by side) ----
  // ctx.crossLedger comes from buildCrossLedgerSummary() in the app, which reads
  // the reconciled position (api/_lib/moneyModel.js): every open receivable /
  // payable grouped by counterparty across self-entered, Zoho, Tally and Odoo,
  // flagged agree / conflict. This is the ONLY place the sources are compared —
  // the blocks above are each source on its own.
  const xl = ctx.crossLedger || null;
  let crossLedgerBlock = 'Only one source of receivables/payables is present (or none) — nothing to cross-check yet.';
  if (xl) {
    const sp = xl.sourcesPresent || {};
    const present = [sp.self && 'your manual/CSV ledger', sp.zoho && 'Zoho Books', sp.tally && 'Tally (Signal)', sp.odoo && 'Odoo (Signal)'].filter(Boolean);
    const srcLabel = (k) => ({ self: 'your ledger', zoho: 'Zoho', tally: 'Tally', odoo: 'Odoo' }[k] || k);
    const dirLines = (label, d) => {
      if (!d) return null;
      const t = d.totalsBySource || {};
      const totalStr = ['self', 'zoho', 'tally', 'odoo'].filter((k) => t[k]).map((k) => `${srcLabel(k)} ${inr(t[k])}`).join(' · ');
      const out = [`${label} totals by source: ${totalStr || 'none'}`];
      if (d.reconciledTotal != null) out.push(`  Reconciled total (each counterparty counted once, from its most trusted source; the figure the app shows): ${inr(d.reconciledTotal)}`);
      if (d.note) out.push(`  Coverage: ${d.note}`);
      if (d.agree && d.agree.length) {
        out.push(`  Agree across sources (${d.agree.length}): ` + d.agree.slice(0, 12).map((a) => `${a.party} ${inr(a.amount)} [${a.sources.join('+')}]`).join('; '));
      }
      if (d.conflict && d.conflict.length) {
        out.push(`  CONFLICT — same counterparty, different numbers (${d.conflict.length}) — surface these, never pick one silently:`);
        d.conflict.slice(0, 12).forEach((c) => {
          out.push('    · ' + c.party + ': ' + Object.keys(c.bySource).map((k) => `${srcLabel(k)} ${inr(c.bySource[k])}`).join(' vs '));
        });
      }
      if (d.singleSource && d.singleSource.length) {
        out.push(`  Only one source has these (${d.singleSource.length}) — Signal, not confirmed: ` + d.singleSource.slice(0, 10).map((s) => `${s.party} ${inr(s.amount)} [${srcLabel(s.source)}]`).join('; '));
      }
      return out.join('\n');
    };
    crossLedgerBlock = [
      `Sources present: ${present.join(', ') || 'none'}.`,
      dirLines('RECEIVABLES', xl.receivables),
      dirLines('PAYABLES', xl.payables),
      'How to use this: where sources AGREE, you may state the figure with confidence and say which sources back it. Where they CONFLICT, give every source\'s number and the gap — never add them, never average, never pick one. Where only ONE source has an item it is Signal. Tally is always Signal on its own. The Pulse Score takes the strongest source available per figure — two agreeing sources beat one connector, and one connector beats a hand-typed number — so say which tier a figure sits at rather than claiming connector data is excluded from the score.'
    ].filter(Boolean).join('\n');
  }

  // ---- Reconciliation state ----
  let reconLine = '';
  if (recon && recon.connected) {
    const c = recon.counts || {};
    const p = recon.provenance || {};
    const srcPair = (p.source_a && p.source_b) ? `${p.source_a} ↔ ${p.source_b}` : 'Zoho invoices ↔ live Razorpay payments';
    const asOf = p.last_verified_at ? ` Last verified match: ${new Date(p.last_verified_at).toISOString().slice(0, 10)}.` : '';
    reconLine = `\nReconciliation (${srcPair} — two independently-operated sources): ${c.verified || 0} Verified, ${c.signal || 0} Signal (single-source / same-sourced), ${c.needs_review || 0} needing review, ${recon.reviewQueueLen || 0} ambiguous payment(s) in the pick-one queue.${asOf} "Verified" here means both sources agree; "Signal" means only one does — never state a Signal match with Verified confidence.`;
  }

  // ---- Reconciler v2 pair findings (Books x Razorpay x Shopify; no bank/GST) ----
  // ctx.reconV2 is the api/reconcile?action=summary-v2 payload. Books is Zoho OR
  // Tally, never blended. Mismatch rows are the screening case — surfaced verbatim.
  const v2 = ctx.reconV2 || null;
  if (v2 && v2.connected) {
    const cc = v2.counts || {};
    const bp = v2.by_pair || {};
    const pairLine = (key, label) => {
      const p = bp[key] || {};
      if (!p.total) return null;
      return `  - ${label}: ${p.verified || 0} verified, ${p.mismatch || 0} mismatch, ${p.partial || 0} partial, ${p.awaiting_books || 0} awaiting books, ${p.fee_unallocated || 0} fee-unallocated, ${p.unmatched || 0} unmatched (of ${p.total})`;
    };
    const lines = [
      pairLine('books_razorpay', 'Books ↔ Razorpay'),
      pairLine('books_shopify', 'Books ↔ Shopify'),
      pairLine('razorpay_shopify', 'Razorpay ↔ Shopify')
    ].filter(Boolean);
    reconLine += `\nReconciler v2 pair jobs (no bank, no GST — books = Zoho OR Tally, never merged): ${cc.verified || 0} verified, ${cc.mismatch || 0} mismatch, ${cc.awaiting_books || 0} awaiting books, ${cc.fee_unallocated || 0} fee-unallocated.`;
    if (lines.length) reconLine += '\n' + lines.join('\n');
    if (Array.isArray(v2.mismatches) && v2.mismatches.length) {
      reconLine += '\n  MISMATCHES (amounts line up, ids/dates conflict — do NOT call these verified, keep visible):';
      reconLine += '\n' + v2.mismatches.slice(0, 8).map((m) => {
        const a = m.amount_a != null ? inr(m.amount_a) : '?';
        const b = m.amount_b != null ? inr(m.amount_b) : '?';
        return `  · ${m.source_a} ${a} (${m.a_ref || '—'}) vs ${m.source_b} ${b} (${m.b_ref || '—'})${m.date_diff_days != null ? ', ' + m.date_diff_days + 'd apart' : ''} — ${m.reason || ''}`;
      }).join('\n');
    }
    if (v2.last_verified_at) reconLine += `\n  Last v2 verified match: ${new Date(v2.last_verified_at).toISOString().slice(0, 10)}.`;
  }

  // ---- Connector freshness / re-auth state (provenance, as columns) ----
  // ctx.connectorStatus: [{ type, connected, needsReauth, lastSuccessAt }]
  let connectorFreshnessBlock = 'Connector sync status not reported in this context.';
  const cs = Array.isArray(ctx.connectorStatus) ? ctx.connectorStatus : null;
  if (cs && cs.length) {
    connectorFreshnessBlock = cs.map((s) => {
      const name = s.type || 'connector';
      if (!s.connected) return `- ${name}: not connected`;
      if (s.needsReauth) return `- ${name}: CONNECTED BUT NEEDS RE-AUTH — its data is stale and must be treated as unverified until the owner reconnects.`;
      const fresh = s.lastSuccessAt ? `last successful sync ${new Date(s.lastSuccessAt).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'no successful sync recorded yet';
      return `- ${name}: connected, ${fresh}`;
    }).join('\n');
  }

  // ---- Divergence between the two sources (passed by the caller) ----
  const sourceDivergenceLine = ctx.sourceDivergence
    ? `\n⚠ SOURCE DISAGREEMENT — LEAD WITH THIS: ${ctx.sourceDivergence}\nThese come from different systems. Report both numbers and the gap; never add them together or pick one silently.`
    : '';

  let historyBlock = 'No past findings recorded yet.';
  if (Array.isArray(ctx.findingsHistory) && ctx.findingsHistory.length) {
    historyBlock = ctx.findingsHistory.map((f) => {
      const d = new Date(f.date).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' });
      return `- ${d} · ${f.vital} (${f.tier}): ${f.summary}`;
    }).join('\n');
  }

  const selfReportedBlocks = [];
  if (provenance && provenance.selfReported) selfReportedBlocks.push('the core P&L / cash / GST figures and the vitals computed from them');
  if (rp) selfReportedBlocks.push('the Quick Ledger receivables/payables');
  if (payments && paymentsSource !== 'razorpay_live') selfReportedBlocks.push('the payments figures');
  if (shopify && snapshotSource === 'upload') selfReportedBlocks.push('the Shopify figures');
  let provenanceLine = selfReportedBlocks.length
    ? `\nImportant: these are SELF-REPORTED (typed or uploaded by hand, not a live connector sync): ${selfReportedBlocks.join('; ')}. Say so plainly when accuracy, verification or "is this real data" comes up. Self-reported data can never corroborate itself or another self-reported figure — only an independently-operated connector can.`
    : '';

  // Per-field provenance (snapshots.input_provenance) — present once the
  // source resolver has built at least one `resolved` snapshot. This is the
  // honest answer to "how much of my score is real data", so it replaces the
  // blanket self-reported paragraph above rather than sitting alongside it.
  const provFields = (provenance && provenance.fields) || null;
  if (provFields) {
    const FIELD_LABEL = {
      cash: 'cash position', revenue: 'revenue', net_profit: 'net profit', burn: 'total spend',
      gst_leak: 'GST/ITC leakage', gst_payable: 'GST payable', recv_total: 'receivables',
      recv_90: 'receivables over 90d', pay_soon: 'payables due (30d)'
    };
    const byTier = { verified: [], connector: [], self: [] };
    Object.keys(provFields).forEach((k) => {
      const f = provFields[k] || {};
      const tier = byTier[f.tier] ? f.tier : 'self';
      const label = FIELD_LABEL[k] || k;
      byTier[tier].push(
        tier === 'verified' ? `${label} (${(f.agree || []).join(' + ')} agree)`
      : tier === 'connector' ? `${label} (${f.source})`
      : label
      );
    });
    const parts = [];
    if (byTier.verified.length) parts.push(`VERIFIED, two sources agree: ${byTier.verified.join('; ')}`);
    if (byTier.connector.length) parts.push(`CONNECTED, one source: ${byTier.connector.join('; ')}`);
    if (byTier.self.length) parts.push(`SELF-REPORTED, typed or uploaded: ${byTier.self.join('; ')}`);
    const pct = provenance.confidence != null ? Math.round(provenance.confidence * 100) : null;
    provenanceLine =
      `\nScore provenance — every figure below feeds the Pulse Score, at the tier shown.` +
      (pct !== null ? ` Overall confidence ${pct}%.` : '') +
      `\n${parts.join('\n')}` +
      `\nWhen asked how trustworthy a number is, name its tier. Never imply a connector figure is excluded from the score, and never state a CONNECTED or SELF-REPORTED figure with VERIFIED confidence.`;

    const conflicts = provenance.conflicts;
    if (Array.isArray(conflicts) && conflicts.length) {
      provenanceLine += `\nSources disagreed on ${conflicts.length} figure(s); the stronger source was used and the gap left visible, never averaged: ` +
        conflicts.map((c) => {
          const vals = Object.keys(c.values || {}).map((k) => `${k} ${inr(c.values[k])}`).join(' vs ');
          return `${FIELD_LABEL[c.field] || c.field} — ${vals} (${c.spread_pct}% apart, used ${c.chosen})`;
        }).join('; ') + '.';
    }
  }

  return {
    companyName, pulseScore, pulseTrend, vitalsLines, pnlBlock,
    paymentsHeader, paymentsBlock,
    shopifyBlock, razorpayLiveBlock,
    booksBlock, tallyBlock, ledgerBlock, crossLedgerBlock, reconLine,
    connectorFreshnessBlock,
    historyBlock, provenanceLine, sourceDivergenceLine, connectors
  };
}
