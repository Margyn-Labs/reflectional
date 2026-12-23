/* Until the first load of the account's data has finished, an empty page means "still reading", not "no figures".
   Set by the refreshAll wrapper in 33-pages.js. Without it a cold open (no saved screen) said "Start with your
   figures" for ~10 s on a large Tally book. */
let mgDataReady = false;
function mgReadingPanel(){ return '<div class="mg-panel mg-empty-panel"><h2>Reading your books…</h2><p>Your figures are on their way. The first open on a device, or after an update, takes a few seconds.</p></div>'; }
/* ============================================================
   NEW PAGES (the agreed mock, app-frame-mock.html): Home,
   Receivables / Payables with Reconciled | By source | Compare,
   Customers / Vendors, GST and tax, Audit log, notifications.

   Read-only over data the app already loads (receivables, payables,
   zohoLedgerRows, tallyData, odooStatus, snapshots, agentActions,
   reconSummary, pendingSuggestions, ledgerEvents). Writes only through
   the existing ledger functions (mark received / paid, delete), each
   behind mgConfirm(). Per-source totals are never added together.
   ============================================================ */

/* ---------- money model: every open invoice/bill, every source ---------- */
const MG_SRC_ORDER = ['zoho', 'tally', 'odoo', 'manual'];   // connector before self-entered (SOURCE_TIER)
const MG_SRC_NAME = { zoho:'Zoho Books', tally:'Tally', odoo:'Odoo', manual:'Manual entries' };
const MG_SRC_LOGO = { zoho:['Z', '#E0482F'], tally:['T', '#1F5FAD'], odoo:['O', '#714B67'], manual:['M', '#5B6472'], razorpay:['R', '#2B6DE8'], cashfree:['C', '#5F259F'], shopify:['S', '#5E8E3E'] };
function mgLogo(src){ const l = MG_SRC_LOGO[src] || ['?', '#8B93A0']; return '<span class="mg-src-logo" style="background:' + l[1] + '">' + l[0] + '</span>'; }

function mgMoneyRowsLocal(dir){
  const out = [];
  try {
    unifiedLedgerRows(dir).forEach(r => out.push({
      party:r.party || 'Unnamed', amount:Number(r.amount) || 0, due:r.due_date || null, ref:r.ref || null,
      src:(r.source === 'manual' || r.source === 'upload') ? 'manual' : r.source, editable:!!r.editable, raw:r.raw || null
    }));
  } catch(e){ /* ledger not ready */ }
  try {
    if(odooConnected && odooStatus){
      const blk = dir === 'recv' ? odooStatus.receivables : odooStatus.payables;
      ((blk && blk.items) || []).forEach(i => out.push({ party:i.party_name || 'Unnamed', amount:Number(i.amount) || 0, due:i.due_date || null, ref:i.ref || null, src:'odoo', editable:false, raw:null }));
    }
  } catch(e){}
  out.forEach(r => { r.key = normPartyName(r.party) || ('~' + String(r.party).toLowerCase()); r.days = daysFromToday(r.due); });
  return out;
}
function mgMoneySources(dir){ const s = new Set(mgMoneyRows(dir).map(r => r.src)); return MG_SRC_ORDER.filter(k => s.has(k)); }

/* One row per counterparty. `amount` comes from the most trusted source that
   has the party (connector before manual); the other sources are compared
   against it, never added to it. Same 2% / ₹1 tolerance as crossLedgerGroups(). */
function mgPartyName(n){ return typeof mgCleanName === 'function' ? mgCleanName(n) : n; }   // 01-core.js
function mgMoneyGroupsLocal(dir){
  const map = new Map();
  mgMoneyRowsLocal(dir).forEach(r => {
    if(!map.has(r.key)) map.set(r.key, { key:r.key, party:mgPartyName(r.party), by:{} });
    const g = map.get(r.key);
    if(!g.by[r.src]) g.by[r.src] = { amount:0, rows:[] };
    g.by[r.src].amount += r.amount; g.by[r.src].rows.push(r);
  });
  return [...map.values()].map(g => {
    const srcs = MG_SRC_ORDER.filter(s => g.by[s]);
    const primary = srcs[0];
    const amts = srcs.map(s => g.by[s].amount);
    const max = Math.max(...amts), min = Math.min(...amts);
    const multi = srcs.length >= 2;
    const status = !multi ? 'single' : ((max - min) <= Math.max(1, max * 0.02) ? 'agree' : 'conflict');
    const prow = g.by[primary].rows;
    const dues = prow.map(r => r.days).filter(d => d !== null);
    const oldest = dues.length ? Math.min(...dues) : null;
    return {
      key:g.key, party:g.party, by:g.by, sources:srcs, primary, status, amount:g.by[primary].amount,
      diff:multi ? max - min : 0, oldestDays:oldest, invoices:prow.length,
      overdue:prow.filter(r => r.days !== null && r.days < 0).reduce((s, r) => s + r.amount, 0),
      due7:prow.filter(r => r.days !== null && r.days <= 7).reduce((s, r) => s + r.amount, 0)
    };
  }).sort((a, b) => b.amount - a.amount);
}
/* ---------- the server position (GET /api/reconcile?action=position) ----------
   The same rules as mgMoneyGroupsLocal(), computed once on the server over
   EVERY open row (this browser only ever received Zoho 250, Tally 100 and
   Odoo 100). Chat, voice and WhatsApp read the same model.
   Freshness: the position is tied to a fingerprint of what this browser has
   loaded (manual entries, connector sync times). Add or settle an entry and
   the fingerprint moves: the page shows the local figures at once and the
   position is fetched again in the background. If the server can't be
   reached, the local model is used, as before. */
let mgPos = null, mgPosSigAt = null, mgPosBusy = null, mgPosTimer = null, mgPosFailed = false;
function mgPosSig(){
  const own = a => (a || []).map(r => r.id + ':' + r.amount + ':' + (r.due_date || '')).join(',');
  const z = (typeof zohoLedgerRows !== 'undefined' && zohoLedgerRows) || {};
  return [(typeof currentUser !== 'undefined' && currentUser && currentUser.id) || '', own(receivables), own(payables),
    (z.receivables || []).length + '/' + (z.payables || []).length + '/' + ((typeof zohoVitals !== 'undefined' && zohoVitals && (zohoVitals.last_synced_at || zohoVitals.as_of)) || ''),
    (typeof tallyData !== 'undefined' && tallyData && tallyData.as_of) || '',
    (typeof odooStatus !== 'undefined' && odooStatus && odooStatus.last_success_at) || ''].join('|');
}
function mgLoadPosition(){
  if(mgPosBusy) return mgPosBusy;
  const sig = mgPosSig();
  mgPosBusy = (async () => {
    try {
      const { data:{ session } } = await sbClient.auth.getSession();
      if(!session) return;
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 12000);
      const res = await fetch('/api/reconcile?action=position', { headers:{ 'Authorization':'Bearer ' + session.access_token }, signal:ctl.signal });
      clearTimeout(timer);
      if(!res.ok) throw new Error('HTTP ' + res.status);
      mgPos = await res.json(); mgPosSigAt = sig; mgPosFailed = false;
      if(typeof mgBcSaveSoon === 'function') mgBcSaveSoon();
      if(typeof tallyData !== 'undefined' && tallyData && tallyData.connected && typeof renderTallyTab === 'function') renderTallyTab();
    } catch(e){ mgPosFailed = true; console.error('[margyn] position:', e.message); }
    finally { mgPosBusy = null; }
    // Arrived after the app stopped waiting for it at start-up: redraw the page on screen with it.
    if(!mgPosFailed && typeof mgFirstLoadDone !== 'undefined' && mgFirstLoadDone) mgPosRedraw();
  })();
  return mgPosBusy;
}
/* Re-draw the page on screen once a fresher position arrives, unless the
   person is typing in it. */
function mgPosRedraw(){
  if(mgPosFailed || mgPosSigAt !== mgPosSig()) return;
  const P = typeof MG_PAGES !== 'undefined' && MG_PAGES[mgCurrentView];
  const host = document.getElementById('view-' + mgCurrentView);
  const ae = document.activeElement;
  const typing = !!(host && ae && ae.matches && ae.matches('input,textarea,select') && host.contains(ae));
  if(P && P.own && host && !typing) mgRenderOwn(mgCurrentView);
}
function mgPosRefreshSoon(){
  clearTimeout(mgPosTimer);
  mgPosTimer = setTimeout(async () => { await mgLoadPosition(); }, 400);
}
function mgPosFor(dir){
  if(!mgPos) return null;
  if(mgPosSigAt !== mgPosSig()){ mgPosRefreshSoon(); return null; }
  return mgPos[dir === 'recv' ? 'receivables' : 'payables'] || null;
}
function mgGroupsFromPos(dir, P){
  const own = new Map(((dir === 'recv' ? receivables : payables) || []).map(r => [String(r.id), r]));
  return P.groups.map(g => {
    const by = {};
    g.sources.forEach(src => {
      by[src] = { amount:g.by[src].amount, rows:(g.by[src].rows || []).map(r => {
        const raw = src === 'manual' && r.id != null ? own.get(String(r.id)) || null : null;
        return { party:mgPartyName(r.party || g.party), amount:r.amount, due:r.due, ref:r.ref, src, editable:!!raw, raw, key:g.key, days:r.days, kind:r.kind || 'trade', usual:r.usual };
      }) };
    });
    return { key:g.key, party:mgPartyName(g.party), by, sources:g.sources, primary:g.primary, status:g.status, amount:g.amount,
      diff:g.diff, oldestDays:g.oldest_days, invoices:g.open_items, overdue:g.overdue, due7:g.due_7d, kind:g.kind || 'trade' };
  });
}
function mgMoneyGroups(dir){
  const P = mgPosFor(dir);
  return P ? mgGroupsFromPos(dir, P) : mgMoneyGroupsLocal(dir);
}
function mgMoneyRows(dir){
  const P = mgPosFor(dir);
  if(!P) return mgMoneyRowsLocal(dir);
  const out = [];
  mgGroupsFromPos(dir, P).forEach(g => g.sources.forEach(s => out.push(...g.by[s].rows)));
  return out;
}
/* A plain sentence when a figure may be short: a source over the server's
   row cap, a source that failed to load, or the fallback local model. */
function mgPosNote(dir){
  const P = mgPosFor(dir);
  if(!P){
    if(!mgPosFailed) return '';
    return 'Showing what this browser loaded. Margyn couldn’t reach the full position, so very large books may show only their first few hundred open items per source.';
  }
  const bits = [];
  const tc = (P.coverage || {}).tally;
  if(tc && tc.basis === 'bills_tied_to_ledgers' && tc.tie){
    const t = tc.tie, parts = [];
    if(t.trimmed && t.trimmed.parties) parts.push(fmtINR(t.trimmed.amount) + ' of bills for ' + t.trimmed.parties + ' customer' + (t.trimmed.parties === 1 ? '' : 's') + ' is already paid according to their ledger (the bills were never knocked off in Tally), so the oldest are left out');
    if(t.added && t.added.parties) parts.push(fmtINR(t.added.amount) + ' owed by ' + t.added.parties + ' customer' + (t.added.parties === 1 ? '' : 's') + ' isn’t split into bills in Tally, so it is shown from their entries');
    bits.push('Each customer’s total follows their ledger balance in Tally: ' + parts.join('; '));
  }
  const ncp = dir === 'recv' && tc && tc.no_credit_period;
  if(ncp && ncp.usual) bits.push(ncp.count.toLocaleString('en-IN') + ' of ' + ncp.of.toLocaleString('en-IN') + ' open bills have no credit period in Tally, so each counts as late once it is older than that customer usually takes to pay (their last six months, at most 90 days)' + (ncp.typical_days != null ? '. Customers with few payments get the usual ' + ncp.typical_days + ' days' : ''));
  else if(ncp) bits.push(tc.no_credit_period.count.toLocaleString('en-IN') + ' of ' + tc.no_credit_period.of.toLocaleString('en-IN') + ' open bills have no credit period in Tally, so they count as late from the bill date');
  if(tc && tc.basis === 'supplier_ledgers') bits.push('Tally doesn’t keep your suppliers’ bills one by one, so what you owe each supplier is worked out from your purchases and payments, oldest bills paid first. Due dates are the bill date plus how long you usually take to pay that supplier' +
    (Number(tc.advances) >= 1 ? '. ' + fmtINR(tc.advances) + ' paid ahead to suppliers is not netted off' : ''));
  if(dir === 'pay' && P.totals && Number(P.totals.other_owed) >= 1) bits.push(fmtINR(P.totals.other_owed) + ' is owed to commission agents, staff and the owner’s family, who are kept under creditors in your books. It is in Open, but not in Overdue to suppliers or the bills due on Home');
  Object.entries(P.coverage || {}).forEach(([s, c]) => { if(c.truncated) bits.push(MG_SRC_NAME[s] + ' has more than ' + c.cap.toLocaleString('en-IN') + ' open items; the first ' + c.rows.toLocaleString('en-IN') + ' are shown'); });
  Object.keys(P.errors || {}).forEach(s => bits.push(MG_SRC_NAME[s] + ' couldn’t be read just now, so it is left out'));
  return bits.length ? bits.join('. ') + '.' : '';
}
// Creditors who aren't trade suppliers (api/_lib/cashFlowModel.creditorKinds): shown, never counted as overdue.
const MG_NON_TRADE = { commission:'Commission', salary:'Salaries', family:'Family and owners' };
function mgBucketOf(days){
  if(days === null || days >= 0) return 'b0';
  const od = -days; return od <= 30 ? 'b0' : od <= 60 ? 'b1' : od <= 90 ? 'b2' : 'b3';
}
const MG_BUCKETS = [['b0', 'Current and 0–30 days'], ['b1', '31–60 days'], ['b2', '61–90 days'], ['b3', '90+ days']];
/* Where a snapshot's GST figure came from. A self-reported zero with no GST source is
   "not measured", not ₹0. Tally gives an estimate from its duty ledgers (last month). */
function mgGstFig(s, field){
  if(!s) return { known:false, src:'No figures yet' };
  const prov = (s.input_provenance || {})[field] || null, v = Number(s[field]) || 0;
  if(prov && prov.source === 'tally') return { known:true, v, src:'Estimate from Tally books, last month' };
  if(prov && prov.source && prov.source !== 'self') return { known:true, v, src:'From ' + (MG_SRC_NAME[prov.source] || prov.source) };
  if(v === 0) return { known:false, src:field === 'gst_leak' ? 'Needs GSTR-2B (Zoho Books)' : 'No GST source connected' };
  return { known:true, v, src:'Entered by you' };
}
/* Ageing per invoice, from each party's most trusted source. Bucketing a party's whole
   balance by its oldest invoice put ₹33 L in 90+ for a customer with one old bill. */
function mgInvoiceAgeing(groups){
  const b = { b0:0, b1:0, b2:0, b3:0 };
  groups.forEach(g => {
    const rows = (g.by && g.by[g.primary] && g.by[g.primary].rows) || [];
    const sum = rows.reduce((t, r) => t + (Number(r.amount) || 0), 0);
    if(rows.length && Math.abs(sum - g.amount) <= Math.max(1, Math.abs(g.amount) * 0.001)) rows.forEach(r => { b[mgBucketOf(r.days)] += Number(r.amount) || 0; });
    else b[mgBucketOf(g.oldestDays)] += g.amount;   // invoice rows not loaded: fall back to the party's oldest
  });
  return b;
}

/* ---------- shared bits ---------- */
function mgStatusBadge(days, dir){
  if(days === null) return '<span class="mg-bdg">No due date</span>';
  if(days < 0) return '<span class="mg-bdg neg">Overdue ' + (-days) + 'd</span>';
  if(days <= 7) return '<span class="mg-bdg warn">Due in ' + days + 'd</span>';
  return '<span class="mg-bdg">' + (dir === 'pay' ? 'Due in ' + days + 'd' : 'Open') + '</span>';
}
function mgAgreeBadge(g){
  if(g.status === 'agree') return '<span class="mg-bdg pos">Agree</span>';
  if(g.status === 'conflict') return '<span class="mg-bdg neg">Conflict ' + escapeHtml(fmtINR(g.diff)) + '</span>';
  return '<span class="mg-bdg">Single source</span>';
}
// A figure with its unit set small: "₹1.84 Cr", "1.7 months" (the text is unchanged, only the unit's size).
function mgFig(v){
  const t = String(v == null ? '' : v), m = t.match(/^(.*\d)(\s?(?:Cr|L|K|months?|days?|weeks?|pts))$/);
  return m ? escapeHtml(m[1]) + '<span class="mg-u">' + m[2] + '</span>' : escapeHtml(t);
}
// A party's name with its initials tile, as the first cell of a row.
function mgWho(name, sub){
  const n = String(name || '').trim(), w = n.split(/\s+/).filter(x => /[A-Za-z0-9]/.test(x));
  const ini = ((w[0] || '?')[0] + (w.length > 1 ? w[1][0] : (w[0] || '').slice(1, 2))).toUpperCase();
  return '<span class="mg-who"><i class="mg-who-av" aria-hidden="true">' + escapeHtml(ini) + '</i><span><b title="' + escapeHtml(n) + '">' + escapeHtml(n) + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</span></span>';
}
// The summary band on a table page: a few figures, then anything wide (the ageing bar).
function mgSum(items, wide){
  return '<div class="mg-sum">' + items.map(([l, v, cls]) => '<div><div class="mg-sum-l">' + escapeHtml(l) + '</div><div class="mg-sum-v' + (cls ? ' ' + cls : '') + '">' + mgFig(v) + '</div></div>').join('') + (wide || '') + '</div>';
}
function mgNum(n){ return escapeHtml(fmtINR(n).replace('₹', '')); }   // table cells: unit lives in the header
// The page's own menu icon, as a small chip in its section colour (decorative).
function mgPageChip(page){
  let svg = '';
  try { const b = document.querySelector('#sidebarNav .pagenav button[data-view="' + (page || mgChipView || mgCurrentView) + '"] svg'); svg = b ? b.outerHTML : ''; } catch(e){}
  return svg ? '<span class="mg-ph-chip" aria-hidden="true">' + svg + '</span>' : '';
}
/* A figure that doesn't agree with the books after the last sync says so on the pages that show it. The server
   names the figure (api/_lib/figureCheck.js); the difference is for Margyn to sort out, not the customer. */
const MG_HELD_PAGES = { Receivables:['receivables'], Customers:['receivables'], Payables:['payables'], Vendors:['payables'], Cash:['cash', 'borrowed', 'cash_flow'], 'Cash flow':['cash', 'borrowed', 'cash_flow'],
  Margin:['sales', 'profit', 'receivables', 'payables', 'cash'], 'CFO pack':['sales', 'profit', 'receivables', 'payables', 'cash'], Overview:['cash', 'receivables', 'payables', 'sales', 'profit'] };
function mgHeldNote(o){
  const held = (typeof mgMar !== 'undefined' && mgMar && mgMar.figures_held) || [], on = MG_HELD_PAGES[o.title] || MG_HELD_PAGES[o.group] || [];
  const w = held.filter(h => on.includes(h.figure)).map(h => h.label);
  return w.length ? '<div class="mg-posnote" role="note" data-figures-held>' + escapeHtml('Margyn is still matching ' + (w.length > 1 ? w.slice(0, -1).join(', ') + ' and ' + w[w.length - 1] : w[0]) + ' with your books after the last sync, so treat ' + (w.length > 1 ? 'those figures' : 'that figure') + ' here as not final yet.') + '</div>' : '';
}
function mgPageHead(o){
  return '<div class="mg-ph">' + mgPageChip() + '<div class="mg-ph-l">' +
    '<div class="mg-crumb">' + escapeHtml(mgOrgShort() + ' / ' + o.group) + '</div>' +
    '<h1 class="mg-title">' + escapeHtml(o.title) + '</h1>' +
    (o.sub ? '<div class="mg-ph-sub">' + escapeHtml(o.sub) + '</div>' : '') +
    (o.scope ? '<div class="mg-scopeline">' + escapeHtml(o.scope) + '</div>' : '') +
    '</div><div class="mg-ph-actions">' + (o.actions || '') + '</div></div>' + mgHeldNote(o);
}
function mgBtn(label, attrs, primary){
  return '<button class="mg-btn' + (primary ? ' primary' : '') + '" type="button" ' + (attrs || '') + '>' + escapeHtml(label) + '</button>';
}
const MG_ICON_EXPORT = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>';
function mgExportBtn(id){ return '<button class="mg-btn" type="button" id="' + id + '">' + MG_ICON_EXPORT + '<span>Export</span></button>'; }
function mgCsv(filename, header, rows){
  const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const blob = new Blob([[header, ...rows].map(r => r.map(esc).join(',')).join('\n')], { type:'text/csv' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename;
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}
function mgLiveCount(){ try { return CONN_FEED_MAP.filter(c => connIsLive(c.key)).length; } catch(e){ return 0; } }
function mgScopeText(srcLabel){ return mgOrgShort() + ' · ' + srcLabel + ' · ' + mgAsOf(); }

/* ---------- Home ---------- */
const MG_VITAL_NAME = { 'Cash Position':'Cash position', 'Receivables Aging':'Receivables ageing', 'Payables Due (30d)':'Payables due in 30 days',
  'GST/ITC Leakage':'GST input credit at risk', 'Net Margin':'Net margin', 'Working Capital Runway':'Working-capital runway' };
function mgVitalName(l){ return MG_VITAL_NAME[l] || l; }
function mgVital(snap, label){ return snap && Array.isArray(snap.vitals) ? snap.vitals.find(v => v.label === label) : null; }
function mgPct(now, prev){ return (prev == null || !isFinite(prev) || prev === 0) ? null : ((now - prev) / Math.abs(prev)) * 100; }
function mgTile(o){
  if(o.need && typeof mgCan === 'function' && !mgCan(o.need)) return '';   // not in this person's role (19g-team.js)
  let chg = '<div class="mg-tile-chg flat">' + (o.note ? escapeHtml(o.note) : '&nbsp;') + '</div>';
  if(o.delta != null && isFinite(o.delta)){
    const up = o.delta > 0, flat = Math.abs(o.delta) < 0.05;
    const good = flat ? null : (up === o.goodUp);
    chg = '<div class="mg-tile-chg ' + (flat ? 'flat' : good ? 'good' : 'bad') + '">' + (flat ? 'No change' : (up ? '▲ ' : '▼ ') + escapeHtml(o.deltaText || Math.abs(o.delta).toFixed(1) + '%')) + ' vs prior</div>';
  }
  return '<button class="mg-tile" type="button" data-go-page="' + o.go + '"' + (o.full ? ' title="' + escapeHtml(o.full) + '"' : '') + '>' +
    '<div class="mg-tile-l">' + escapeHtml(o.label) + '</div>' +
    '<div class="mg-tile-v">' + mgFig(o.value) + '</div>' + chg +
    '<div class="mg-tile-src">' + escapeHtml(o.src) + '</div></button>';
}
function mgCashChart(hist){
  const W = 640, H = 200, padL = 56, padB = 24, padT = 12, padR = 28;
  const pts = hist.map(s => Number(s.cash) || 0);
  if(pts.length < 2) return '<div class="mg-empty">Cash history appears after your second snapshot.</div>';
  const max = Math.max(...pts) * 1.1 || 1;
  const x = i => padL + i * (W - padL - padR) / (pts.length - 1);
  const y = v => H - padB - (v / max) * (H - padB - padT);
  const d = pts.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ',' + y(v).toFixed(1)).join('');
  let grid = '';
  [0, 0.5, 1].forEach(f => { const v = max / 1.1 * f; grid += '<line x1="' + padL + '" x2="' + W + '" y1="' + y(v) + '" y2="' + y(v) + '" stroke="#ECEAE4"/><text x="0" y="' + (y(v) + 4) + '" class="mg-ax">' + escapeHtml(fmtINR(v, 'tile').replace('₹', '')) + '</text>'; });
  let ticks = '';
  const step = Math.max(1, Math.ceil(hist.length / 6));
  hist.forEach((s, i) => { if(i % step === 0 || i === hist.length - 1) ticks += '<text x="' + x(i) + '" y="' + (H - 6) + '" class="mg-ax" text-anchor="middle">' + escapeHtml(new Date(s.created_at).toLocaleDateString('en-IN', { timeZone:'Asia/Kolkata', day:'numeric', month:'short' })) + '</text>'; });
  return '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" role="img" aria-label="Cash position over time">' + grid +
    '<path d="' + d + 'L' + x(pts.length - 1) + ',' + (H - padB) + 'L' + x(0) + ',' + (H - padB) + 'Z" fill="#0E8F5C" opacity=".08"/>' +
    '<path d="' + d + '" fill="none" stroke="#0E8F5C" stroke-width="2"/>' + ticks + '</svg>';
}
function mgDecisions(){
  const out = [];
  try { ((agentActions && agentActions.actions) || []).forEach(a => out.push({ t:a.title, s:(AGENT_KIND_LABEL[a.kind] || a.kind) + ' · Margyn' + (a.confidence != null ? ' · ' + Math.round(a.confidence * 100) + '% sure' : ''), amt:Number(a.amount) || 0 })); } catch(e){}
  try { ((reconSummary && reconSummary.connected && reconSummary.review_queue) || []).forEach(q => out.push({ t:(q.customer_name || 'Payment') + ': ' + (q.reason || 'needs review'), s:'Reconciliation · ' + (q.invoice_number || ''), amt:Number(q.amount) || 0 })); } catch(e){}
  try { (pendingSuggestions || []).forEach(p => {
    const ents = (p.proposal && p.proposal.entries) || [];
    const first = ents[0] || {};
    out.push({ t:'Forwarded on WhatsApp' + (first.party ? ': ' + first.party : ''), s:'Import' + (ents.length > 1 ? ' · ' + ents.length + ' figures' : '') + (p.from_phone ? ' · ' + waPrettyPhone(p.from_phone) : ''),
      amt:ents.reduce((t, x) => t + (Number(x.amount) || 0), 0) });
  }); } catch(e){}
  return out.sort((a, b) => b.amt - a.amt);
}
function mgDisagreements(){
  const out = [];
  [['recv', 'receivables'], ['pay', 'payables']].forEach(([dir, page]) => {
    mgMoneyGroups(dir).filter(g => g.status === 'conflict').forEach(g => out.push({
      t:g.party, s:g.sources.map(s => MG_SRC_NAME[s] + ' ' + fmtINR(g.by[s].amount)).join(' · '), amt:g.diff, page
    }));
  });
  try {
    const c = snapshots[0] && snapshots[0].source_conflicts;
    // Same shape renderSourceConflicts() reads: { field, values:{source:amount}, spread_pct, chosen }
    (Array.isArray(c) ? c : []).forEach(x => {
      const vals = x.values || {};
      const nums = Object.values(vals).map(Number).filter(isFinite);
      out.push({ t:CONFLICT_FIELD_LABEL[x.field] || x.field || 'Figure',
        s:Object.keys(vals).map(k => (SOURCE_DISPLAY[k] || k) + ' ' + fmtINR(vals[k])).join(' · '), amt:nums.length > 1 ? Math.max(...nums) - Math.min(...nums) : 0, page:'books' });
    });
  } catch(e){}
  return out.sort((a, b) => b.amt - a.amt);
}
function mgRenderHome(){
  const host = document.getElementById('view-home'); if(!host) return;
  const s = (snapshots || [])[0] || null, p = (snapshots || [])[1] || null;
  const recv = mgMoneyGroups('recv'), pay = mgMoneyGroups('pay');
  const overdue = recv.reduce((t, g) => t + g.overdue, 0);
  // Bills due in the next 7 days, and bills already overdue, apart: "due in 7 days ₹25.4 L" was bills 39–770 days late.
  // Trade suppliers only: commission, salaries and family balances kept under creditors aren't bills falling due.
  const payRows = pay.filter(g => !g.kind || g.kind === 'trade').flatMap(g => ((g.by[g.primary] || {}).rows || []).filter(r => !r.kind || r.kind === 'trade'));
  const due7 = payRows.filter(r => r.days !== null && r.days >= 0 && r.days <= 7).reduce((t, r) => t + r.amount, 0);
  const payLate = payRows.filter(r => r.days !== null && r.days < 0);
  const payLateAmt = payLate.reduce((t, r) => t + r.amount, 0), payOldest = payLate.length ? -Math.min(...payLate.map(r => r.days)) : 0;
  const nOver = recv.filter(g => g.overdue > 0).length, nDue = pay.filter(g => (!g.kind || g.kind === 'trade') && ((g.by[g.primary] || {}).rows || []).some(r => r.days !== null && r.days >= 0 && r.days <= 7)).length;
  const billwise = typeof mgMar !== 'undefined' && mgMar && mgMar.working_capital ? mgMar.working_capital.suppliers_tracked_billwise : null;
  const payNote = billwise === false ? (payLateAmt > 0 ? fmtINR(payLateAmt, 'tile') + ' past when you usually pay' : 'Due dates from when you usually pay each supplier')
    : (payLateAmt > 0 ? fmtINR(payLateAmt, 'tile') + ' already overdue (oldest ' + payOldest + ' days)' : nDue + ' vendor' + (nDue === 1 ? '' : 's') + ' to pay');
  const live = mgLiveCount();
  const srcLine = 'Reconciled · ' + (live ? live + ' source' + (live === 1 ? '' : 's') + ' live' : 'self-entered');
  const runway = mgVital(s, 'Working Capital Runway'), runwayP = mgVital(p, 'Working Capital Runway');
  const rNow = runway ? parseFloat(runway.value) : null, rPrev = runwayP ? parseFloat(runwayP.value) : null;
  const tiles = !s ? '' : '<div class="mg-tiles">' +
    mgTile({ need:'view_cash', label:'Cash', value:fmtINR(s.cash, 'tile'), full:fmtINR(s.cash), delta:p ? mgPct(Number(s.cash), Number(p.cash)) : null, goodUp:true, src:srcLine, go:'cash' }) +
    mgTile({ need:'view_cash', label:'Working-capital runway', value:rNow != null ? rNow.toFixed(1) + ' months' : 'n/a', full:'Cash plus receivables, less bills due in 30 days and overdraft drawn, in months of running costs',
      delta:(rNow != null && rPrev != null) ? rNow - rPrev : null, deltaText:(rNow != null && rPrev != null) ? Math.abs(rNow - rPrev).toFixed(1) + ' months' : '', goodUp:true, src:srcLine, go:'pulse' }) +
    mgTile({ need:'view_receivables', label:'Receivables overdue', value:fmtINR(overdue, 'tile'), full:fmtINR(overdue), delta:null, note:nOver + ' customer' + (nOver === 1 ? '' : 's') + ' overdue', goodUp:false, src:srcLine, go:'receivables' }) +
    mgTile({ need:'view_payables', label:'Payables due in 7 days', value:fmtINR(due7, 'tile'), full:fmtINR(due7) + ' due in the next 7 days' + (payLateAmt > 0 ? '; ' + fmtINR(payLateAmt) + ' already overdue on top' : ''), delta:null, note:payNote, goodUp:false, src:srcLine, go:'payables' }) +
    (() => { const G = mgGstFig(s, 'gst_payable');
      return mgTile({ need:'view_gst', label:'GST payable this month', value:G.known ? fmtINR(G.v, 'tile') : 'n/a', full:G.known ? fmtINR(G.v) : '', delta:G.known && p && mgGstFig(p, 'gst_payable').known ? mgPct(G.v, Number(p.gst_payable)) : null, goodUp:false, src:G.src, go:'gst' }); })() +
    '</div>';

  // Pulse: the three vitals moving the score most, in points vs a neutral 50.
  let pulse = '<div class="mg-empty">Your Pulse Score appears after your first snapshot.</div>';
  if(s){
    const band = scoreBand(s.pulse_score);
    const d = p ? s.pulse_score - p.pulse_score : null;
    const drivers = (s.vitals || []).map(v => ({ label:mgVitalName(v.label), pts:(Number(v.score) - 50) * vitalWeight(v.label, s.vitals) }))
      .sort((a, b) => Math.abs(b.pts) - Math.abs(a.pts)).slice(0, 3);
    pulse = '<div class="mg-pulse"><div class="mg-pulse-n">' + escapeHtml(String(s.pulse_score)) + '</div><div>' +
      '<span class="mg-band ' + band.cls + '">' + escapeHtml(band.label) + '</span>' +
      '<div class="mg-fine">' + escapeHtml((d === null ? 'First reading' : d === 0 ? 'No change on last reading' : (d > 0 ? 'Up ' : 'Down ') + Math.abs(d) + ' on last reading') +
        (s.confidence != null ? ' · ' + Math.round(Number(s.confidence) * 100) + '% confidence' : '')) + '</div></div></div>' +
      '<ul class="mg-drivers">' + drivers.map(x => '<li><span>' + escapeHtml(x.label) + '</span><span class="mg-pts ' + (x.pts < 0 ? 'neg' : 'pos') + '">' + (x.pts < 0 ? '−' : '+') + Math.abs(x.pts).toFixed(0) + ' pts</span></li>').join('') + '</ul>' +
      '<button class="mg-link" type="button" data-go-page="pulse">What would move it →</button>';
  }
  const dec = mgDecisions(), dis = mgDisagreements();
  const listRows = (arr, cls) => arr.slice(0, 5).map(x => '<div class="mg-li"><div><div class="mg-li-t">' + escapeHtml(x.t) + '</div><div class="mg-li-s">' + escapeHtml(x.s) + '</div></div><div class="mg-li-a' + (cls ? ' ' + cls : '') + '">' + escapeHtml(fmtINR(x.amt)) + '</div></div>').join('');
  const bookHist = typeof mgCashHistorySeries === 'function' ? mgCashHistorySeries(90) : null;
  const hist = bookHist || (snapshots || []).slice(0, 13).slice().reverse();
  const brief = s && s.briefing;
  const fc = s && typeof mgForecastPanel === 'function' ? mgForecastPanel() : null;
  // Margyn's desk (25-margyn.js): greeted by name, Margyn's read of the
  // business, how it works on its own, what needs you and what it's on.
  // A team member also sees the role they're signed in as.
  const who = typeof mgActorName === 'function' ? mgActorName() : '';
  const first = who ? who.split(' ')[0] : ((typeof mgrName !== 'undefined' && mgrName) || '');
  const since = typeof currentUser !== 'undefined' && currentUser && typeof lsGet === 'function' && lsGet('mg.lastSeen.' + currentUser.id, '');
  const desk = typeof mgrDeskTop === 'function';
  host.innerHTML = mgPageHead({ group:'Overview', title:first ? (since ? 'Welcome back, ' : 'Welcome, ') + first : (desk ? 'Welcome back' : 'Home'),
      sub:who ? 'Signed in as ' + mgActor.roleLabel + (mgCan('edit') ? '' : ', read-only') + '. You see what your role allows.' : '', scope:mgScopeText('Reconciled') }) +
    (s ? '' : !mgDataReady ? mgReadingPanel() : (typeof zohoReadingNow === 'function' && zohoReadingNow())
      ? '<div class="mg-panel mg-empty-panel" data-zoho-reading><h2>Reading your Zoho Books…</h2><p>' + escapeHtml(zohoReadingNow()) + ' Your figures appear here by themselves when it’s done; no need to refresh.</p></div>'
      : '<div class="mg-panel mg-empty-panel"><h2>Start with your figures</h2><p>Import a workbook or connect a source, and Margyn fills this page in.</p>' + mgBtn('Import a file', 'data-go-page="import"', true) + ' ' + mgBtn('Connect a source', 'data-go-page="sources"') + '</div>');
  const cashPanel = typeof mgCan === 'function' && !mgCan('view_cash') ? '' : fc || ('<div class="mg-panel"><div class="mg-panel-h"><h2>Cash position</h2><span class="mg-aside">' + (bookHist ? 'Last 90 days, from your books' : hist.length ? 'Last ' + hist.length + ' readings' : '') + '</span>' +
    (s ? '<button class="mg-btn mg-btn-sm" type="button" data-fc-adjust>Show forecast</button>' : '') + '</div><div class="mg-panel-b">' + mgCashChart(hist) + '</div></div>');
  const disPanel = '<div class="mg-panel"><div class="mg-panel-h"><h2>Sources disagree</h2>' + (dis.length ? '<button class="mg-link mg-aside" type="button" data-compare="receivables">Open in Compare →</button>' : '') + '</div>' +
    (dis.length ? listRows(dis, 'neg') : '<div class="mg-empty">Your connected sources agree.</div>') + '</div>';
  const briefPanel = brief ? '<div class="mg-panel mg-ai-panel"><div class="mg-panel-h"><h2>Margyn’s briefing</h2><span class="mg-ai-tag">Written by Margyn</span><span class="mg-aside">' + escapeHtml(s.briefing_generated_at ? fmtDate(s.briefing_generated_at) : '') + '</span></div><div class="mg-panel-b"><p>' + escapeHtml(brief) + '</p></div></div>' : '';
  if(desk){
    // Quick actions under the title: only the pages this person's role may open.
    const can = pg => typeof mgPageAllowed !== 'function' || mgPageAllowed(pg);
    const ic = pg => { const b = document.querySelector('#sidebarNav .pagenav button[data-view="' + pg + '"] svg'); return b ? b.outerHTML : ''; };
    const qa = '<div class="mgh-qa">' + [
      can('inbox') ? '<button type="button" data-go-page="inbox">' + ic('inbox') + 'Review Inbox' + (dec.length ? ' <b>' + dec.length + '</b>' : '') + '</button>' : '',
      can('invoicing') ? '<button type="button" data-go-page="invoicing">' + ic('invoicing') + 'New invoice</button>' : '',
      can('books') ? '<button type="button" data-go-page="ledger">' + ic('books') + 'Add a bill</button>' : '',
      can('calculate') ? '<button type="button" data-go-page="import">' + ic('calculate') + 'Import a file</button>' : '',
      can('cfopack') ? '<button type="button" data-go-page="cfo-pack">' + ic('cfopack') + 'This month’s CFO pack</button>' : ''].join('') + '</div>';
    // Pulse sits in Margyn's read: the score as a ring, and the three vitals moving it most.
    let ring = '';
    if(s){
      const band = scoreBand(s.pulse_score), d = p ? s.pulse_score - p.pulse_score : null, sc = Math.max(0, Math.min(100, Number(s.pulse_score) || 0));
      const drivers = (s.vitals || []).map(v => ({ label:mgVitalName(v.label), pts:(Number(v.score) - 50) * vitalWeight(v.label, s.vitals) })).sort((x, y) => Math.abs(y.pts) - Math.abs(x.pts)).slice(0, 3);
      ring = '<div class="mgh-pulse" title="Pulse Score: operating health, not a credit score"><button type="button" class="mgh-ring ' + band.cls + '" data-go-page="pulse" aria-label="Pulse Score ' + sc + ', ' + escapeHtml(band.label) + '">' +
        '<svg viewBox="0 0 96 96" aria-hidden="true"><circle cx="48" cy="48" r="41" fill="none" stroke="#F1EFEA" stroke-width="8"/><circle class="mgh-ring-v" cx="48" cy="48" r="41" fill="none" stroke-width="8" stroke-linecap="round" stroke-dasharray="' + (sc / 100 * 257.6).toFixed(1) + ' 258"/></svg>' +
        '<span><b class="mg-pulse-n">' + escapeHtml(String(s.pulse_score)) + '</b><i>' + escapeHtml(band.label) + '</i></span></button>' +
        '<div class="mgh-drv">' + drivers.map(x => '<div><span>' + escapeHtml(x.label) + '</span><span class="mg-pts ' + (x.pts < 0 ? 'neg' : 'pos') + '">' + (x.pts < 0 ? '−' : '+') + Math.abs(x.pts).toFixed(0) + ' pts</span></div>').join('') +
        '<div class="mgh-fine">' + escapeHtml((d === null ? 'First reading' : d === 0 ? 'No change on last reading' : (d > 0 ? 'Up ' : 'Down ') + Math.abs(d) + ' on last reading') + (s.confidence != null ? ' · ' + Math.round(Number(s.confidence) * 100) + '% confidence' : '')) + '</div>' +
        '<button class="mg-link" type="button" data-go-page="pulse">What would move it →</button></div></div>';
    }
    const cap = s ? '<p class="mgh-cap">' + escapeHtml(srcLine + (mgAsOf ? ' · ' + mgAsOf() : '')) + '</p>' : '';
    host.innerHTML += qa + mgrDeskTop({ ring, tiles:tiles + cap, cash:cashPanel, dis:'<div class="mg-row3 mgd-one">' + disPanel + '</div>', brief:briefPanel });
    const q = host.querySelector('.mgh-qa'), ph = host.querySelector('.mg-ph'); if(q && ph) ph.after(q);
    mghRingSettle(host);
    return;
  }
  host.innerHTML += tiles +
    '<div class="mg-row2">' + cashPanel +
      '<div class="mg-panel"><div class="mg-panel-h"><h2>Pulse Score</h2><span class="mg-aside">Operating health, not a credit score</span></div><div class="mg-panel-b">' + pulse + '</div></div>' +
    '</div>' +
    '<div class="mg-row3">' +
      '<div class="mg-panel"><div class="mg-panel-h"><h2>Needs your decision</h2>' + (dec.length ? '<button class="mg-link mg-aside" type="button" data-go-page="inbox">All ' + dec.length + ' in Inbox →</button>' : '') + '</div>' +
        (dec.length ? listRows(dec) : '<div class="mg-empty">Nothing is waiting on you.</div>') + '</div>' + disPanel +
    '</div>' + briefPanel;
}

/* Home is redrawn as each answer lands (saved screen, readings, money lists, Margin, the new reading), and the ring's
   sweep is a CSS animation on the new element, so it played from zero 3–5 times on a fresh load (1 Nov 2026).
   Now it sweeps once: a redraw during the sweep carries on from where it was, and after that a changed score glides
   from the old value to the new one. */
let mghRing = null;   // { at, dash } of the first sweep, then the value on screen
function mghRingSettle(host){
  const c = host.querySelector('.mgh-ring-v'); if(!c) return;
  const dash = c.getAttribute('stroke-dasharray'), now = Date.now();
  if(!mghRing){ mghRing = { at:now, dash }; return; }
  const left = 1150 - (now - mghRing.at);
  if(left > 0){ c.style.animationDelay = ((150 - (now - mghRing.at)) / 1000) + 's'; mghRing.dash = dash; return; }
  c.classList.add('settled');
  if(dash !== mghRing.dash){
    c.setAttribute('stroke-dasharray', mghRing.dash); c.getBoundingClientRect();
    requestAnimationFrame(() => c.setAttribute('stroke-dasharray', dash));
  }
  mghRing.dash = dash; mghRing.at = 0;
}

/* ---------- Receivables / Payables ---------- */
let mgMoneySrc = 'reconciled';          // 'reconciled' | 'compare' | a source key; shared by the money + party pages
let mgMoneyAge = null;                  // aging bucket filter
let mgMoneyQ = '';                      // customer / vendor search
function mgMoneyMode(dir){
  if(mgMoneySrc === 'reconciled' || mgMoneySrc === 'compare') return mgMoneySrc;
  return mgMoneySources(dir).includes(mgMoneySrc) ? mgMoneySrc : 'reconciled';
}
function mgRenderMoney(dir){
  const page = dir === 'recv' ? 'receivables' : 'payables';
  const host = document.getElementById('view-' + page); if(!host) return;
  const who = dir === 'recv' ? 'Customer' : 'Vendor';
  const mode = mgMoneyMode(dir);
  const srcs = mgMoneySources(dir);
  const q = mgMoneyQ.trim().toLowerCase();
  const modeLabel = mode === 'reconciled' ? 'Reconciled' : mode === 'compare' ? 'Compare' : MG_SRC_NAME[mode];
  const seg = '<div class="mg-seg" role="tablist">' +
    [['reconciled', 'Reconciled'], ['bysource', 'By source'], ['compare', 'Compare']].map(([k, l]) =>
      '<button type="button" role="tab" data-money-mode="' + k + '" class="' + ((k === mode || (k === 'bysource' && MG_SRC_ORDER.includes(mode))) ? 'on' : '') + '">' + l + '</button>').join('') + '</div>' +
    (MG_SRC_ORDER.includes(mode) ? '<div class="mg-seg">' + srcs.map(s => '<button type="button" data-money-src="' + s + '" class="' + (s === mode ? 'on' : '') + '">' + escapeHtml(MG_SRC_NAME[s]) + '</button>').join('') + '</div>' : '');
  let body = '', count = 0, csv = null;

  if(!srcs.length){
    body = '<div class="mg-panel mg-empty-panel"><h2>No open ' + (dir === 'recv' ? 'receivables' : 'payables') + '</h2><p>Add one in the Ledger, import a file, or connect Zoho Books, Tally or Odoo.</p>' +
      mgBtn('Open the Ledger', 'data-go-page="ledger"') + '</div>';
  } else if(mode === 'compare'){
    const groups = mgMoneyGroups(dir).filter(g => !q || g.party.toLowerCase().includes(q));
    count = groups.length;
    body = '<div class="mg-panel mg-gridwrap mg-bleed"><table class="mg-grid comfy"><thead><tr><th>' + who + '</th>' +
      srcs.map(s => '<th class="r">' + escapeHtml(MG_SRC_NAME[s]) + ' (₹)</th>').join('') + '<th class="r">Difference (₹)</th><th>Agreement</th></tr></thead><tbody>' +
      groups.map(g => '<tr class="mg-click" data-open-party="' + escapeHtml(g.key) + '" data-dir="' + dir + '"><td>' + mgWho(g.party) + '</td>' +
        srcs.map(s => g.by[s] ? '<td class="r">' + mgNum(g.by[s].amount) + '</td>' : '<td class="r mg-muted">not listed</td>').join('') +
        '<td class="r' + (g.status === 'conflict' ? ' mg-diff' : ' mg-muted') + '">' + (g.status === 'single' ? '—' : mgNum(g.diff)) + '</td><td>' + mgAgreeBadge(g) + '</td></tr>').join('') +
      '</tbody></table><div class="mg-foot-note">Compared per ' + who.toLowerCase() + ', because invoice numbers differ between systems. Each column is exactly what that system says; “not listed” means that source didn’t send an open item for this ' + who.toLowerCase() + '. Agreement is judged across the sources that list it. Totals are never added across sources.</div></div>';
    csv = [[who, ...srcs.map(s => MG_SRC_NAME[s] + ' (INR)'), 'Difference (INR)', 'Agreement'],
      groups.map(g => [g.party, ...srcs.map(s => g.by[s] ? Math.round(g.by[s].amount) : ''), g.status === 'single' ? '' : Math.round(g.diff), g.status])];
  } else {
    // Reconciled: one row per party from its most trusted source. By source: that system's invoices.
    let rows;
    if(mode === 'reconciled'){
      rows = mgMoneyGroups(dir).map(g => ({ party:g.party, amount:g.amount, days:g.oldestDays, ref:g.invoices + ' open', g, src:g.primary, kind:g.kind || 'trade' }));
    } else {
      rows = mgMoneyRows(dir).filter(r => r.src === mode).map(r => ({ party:r.party, amount:r.amount, days:r.days, ref:r.ref || '—', r, src:r.src, kind:r.kind || 'trade' }));
    }
    let buckets = { b0:0, b1:0, b2:0, b3:0 };
    if(mode === 'reconciled') buckets = mgInvoiceAgeing(rows.map(r => r.g));
    else rows.forEach(r => { buckets[mgBucketOf(r.days)] += r.amount; });
    const btot = Object.values(buckets).reduce((a, b) => a + b, 0) || 1;
    const allRows = rows;   // before the search and age filters: the band describes the whole list
    rows = rows.filter(r => (!q || r.party.toLowerCase().includes(q)) && (!mgMoneyAge || mgBucketOf(r.days) === mgMoneyAge));
    count = rows.length;
    const total = rows.reduce((t, r) => t + r.amount, 0);
    const colors = { b0:'var(--brand)', b1:'var(--warn)', b2:'#C77A2E', b3:'var(--neg)' };
    const SHORT = { b0:'0–30 days', b1:'31–60', b2:'61–90', b3:'90+' };
    const open = Object.values(buckets).reduce((a, b) => a + b, 0);
    const overdue = mode === 'reconciled' ? allRows.reduce((t, r) => t + (Number(r.g.overdue) || 0), 0) : allRows.reduce((t, r) => t + (r.kind === 'trade' && r.days != null && r.days < 0 ? r.amount : 0), 0);
    // Payables: commission agents, staff and family kept under creditors, owed but not overdue to suppliers.
    const otherOwed = dir === 'pay' ? allRows.reduce((t, r) => t + (r.kind !== 'trade' ? r.amount : 0), 0) : 0;
    const age = '<div class="mg-age"><div class="mg-age-bar">' + MG_BUCKETS.map(([k]) => buckets[k] > 0 ? '<i style="flex:' + (buckets[k] / btot * 100).toFixed(2) + ';background:' + colors[k] + '"></i>' : '').join('') + '</div>' +
      '<div class="mg-aging">' + MG_BUCKETS.map(([k, l]) =>
        '<button type="button" data-money-age="' + k + '" class="' + (mgMoneyAge === k ? 'on' : '') + '" title="Show only ' + escapeHtml(l) + '" style="--k:' + colors[k] + '"><span class="mg-ag-l">' + SHORT[k] + '</span> <span class="mg-ag-v">' + escapeHtml(fmtINR(buckets[k], 'tile')) + '</span></button>').join('') + '</div></div>';
    body = mgSum([['Open', fmtINR(open, 'tile')], [otherOwed >= 1 ? 'Overdue to suppliers' : 'Overdue', fmtINR(overdue, 'tile'), overdue > 0 ? 'bad' : '']]
        .concat(otherOwed >= 1 ? [['Commission, staff, family', fmtINR(otherOwed, 'tile')]] : [])
        .concat([[mode === 'reconciled' ? who + 's' : 'Open items', String(allRows.length)]]), age) +
      '<div class="mg-panel mg-gridwrap mg-bleed"><table class="mg-grid comfy mg-rows2"><thead><tr><th>' + who + '</th><th>' + (mode === 'reconciled' ? 'Invoices' : 'Reference') + '</th><th>Status</th><th class="r">Open amount (₹)</th><th>' + (mode === 'reconciled' ? 'Agreement' : 'Source') + '</th>' + (mode === 'reconciled' ? '<th>Sources</th>' : '') + '<th></th></tr></thead><tbody>' +
      rows.map((r, i) => '<tr class="mg-click" data-open-party="' + escapeHtml(r.g ? r.g.key : r.r.key) + '" data-dir="' + dir + '"><td>' + mgWho(r.party, MG_NON_TRADE[r.kind] ? escapeHtml(MG_NON_TRADE[r.kind]) : '') + '</td><td class="mg-mono">' + escapeHtml(r.ref) + '</td><td>' + (MG_NON_TRADE[r.kind] ? '<span class="mg-bdg">Not a supplier bill</span>' : mgStatusBadge(r.days, dir)) + '</td><td class="r mg-amt">' + mgNum(r.amount) + '</td>' +
        (mode === 'reconciled' ? '<td>' + mgAgreeBadge(r.g) + '</td><td><span class="mg-srcs">' + r.g.sources.map(mgLogo).join('') + '</span></td>' : '<td><span class="mg-srccell">' + mgLogo(r.src) + escapeHtml(r.src === 'manual' ? 'Entered by you' : (mgSourceHealth(r.src).text || '')) + '</span></td>') +
        '<td class="r">' + (r.r && r.r.editable && r.r.raw ? '<button class="mg-row-act" type="button" data-money-settle="' + i + '">' + (dir === 'recv' ? 'Mark received' : 'Mark paid') + '</button>' : '') + '</td></tr>').join('') +
      '</tbody><tfoot><tr><td colspan="3">Total' + (mode === 'reconciled' ? ', each ' + who.toLowerCase() + ' counted once' : ', ' + MG_SRC_NAME[mode] + ' only') + '</td><td class="r">' + mgNum(total) + '</td><td colspan="' + (mode === 'reconciled' ? 3 : 2) + '"></td></tr></tfoot></table></div>';
    host.__rows = rows;
    csv = [[who, mode === 'reconciled' ? 'Invoices' : 'Reference', 'Days to due (negative = overdue)', 'Open amount (INR)', mode === 'reconciled' ? 'Agreement' : 'Source'],
      rows.map(r => [r.party, r.ref, r.days == null ? '' : r.days, Math.round(r.amount), mode === 'reconciled' ? r.g.status : MG_SRC_NAME[r.src]])];
  }
  host.__csv = csv;
  host.innerHTML = mgPageHead({ group:'Money', title:dir === 'recv' ? 'Receivables' : 'Payables', scope:mgScopeText(modeLabel),
      sub:mode === 'compare' ? 'Each source side by side. Totals are never added across sources.' : (dir === 'recv' ? 'What customers owe you' : 'What you owe vendors') + (mode === 'reconciled' ? ', each ' + who.toLowerCase() + ' counted once' : ', as ' + MG_SRC_NAME[mode] + ' has it'),
      actions:mgExportBtn('mgExport-' + page) + (dir === 'recv' ? mgBtn('New invoice', 'data-go-page="invoicing"', true) : mgBtn('Add a bill', 'data-go-page="ledger"', true)) }) +
    '<div class="mg-toolbar">' + seg + '<input class="mg-search" type="search" placeholder="Find a ' + who.toLowerCase() + '" value="' + escapeHtml(mgMoneyQ) + '" data-money-q>' +
    (mgMoneyAge ? '<button class="mg-chip" type="button" data-money-age="">Age ' + escapeHtml(MG_BUCKETS.find(b => b[0] === mgMoneyAge)[1]) + ' ✕</button>' : '') +
    '<span class="mg-count">' + count + (mode === 'reconciled' || mode === 'compare' ? ' ' + who.toLowerCase() + (count === 1 ? '' : 's') : ' open') + '</span></div>' +
    (mgPosNote(dir) ? '<div class="mg-posnote" role="note">' + escapeHtml(mgPosNote(dir)) + '</div>' : '') + body;
  // The summary band leads the page, above the mode switch and search.
  const sum = host.querySelector('.mg-sum'), tb = host.querySelector('.mg-toolbar'); if(sum && tb) tb.before(sum);
}

/* ---------- Customers / Vendors ----------
   Everyone with an open item in any source, plus everyone in the party
   master (ledger_parties) who has none right now. New customers and
   vendors are created here; see 19f-parties.js. */
let mgPartyFilter = { recv:'all', pay:'all' };   // Customers / Vendors filter pill
let mgAuditFilter = 'all';                       // Audit log: all | ledger | team
function mgRenderParties(dir){
  const page = dir === 'recv' ? 'customers' : 'vendors';
  const host = document.getElementById('view-' + page); if(!host) return;
  const who = dir === 'recv' ? 'Customer' : 'Vendor';
  const q = mgMoneyQ.trim().toLowerCase();
  const all = mgMoneyGroups(dir);
  // Filter pills (mock v9): everyone, those overdue, and where sources differ (customers) or GST is at risk (vendors).
  let risky = new Set(); try { if(dir === 'pay' && zohoConnected && zohoVitals) risky = new Set((zohoVitals.gst_top_at_risk_vendors || []).map(v => normPartyName(v.vendor_name || ''))); } catch(e){}
  const third = dir === 'recv' ? ['differ', 'Sources differ', g => g.status === 'conflict'] : ['gst', 'GST at risk', g => risky.has(g.key)];
  const PF = { all:() => true, overdue:g => g.overdue > 0, [third[0]]:third[2] };
  const pf = PF[mgPartyFilter[dir]] ? mgPartyFilter[dir] : 'all';
  const groups = all.filter(g => (!q || g.party.toLowerCase().includes(q)) && PF[pf](g));
  const master = ((typeof khataParties !== 'undefined' && khataParties) || []).filter(p => mgPartyFits(p, dir));
  const masterOf = g => master.find(p => normPartyName(p.name) === g.key) || null;
  const listed = new Set(all.map(g => g.key));
  const idle = pf !== 'all' ? [] : master.filter(p => !listed.has(normPartyName(p.name)) && (!q || (p.name || '').toLowerCase().includes(q) || (p.gstin || '').toLowerCase().includes(q)));
  const count = groups.length + idle.length;
  host.__csv = [[who, 'GSTIN', 'Sources', 'Open invoices', 'Outstanding (INR)', 'Overdue (INR)', 'Agreement'],
    groups.map(g => { const m = masterOf(g); return [g.party, (m && m.gstin) || '', g.sources.map(s => MG_SRC_NAME[s]).join(' + '), g.invoices, Math.round(g.amount), Math.round(g.overdue), g.status]; })
      .concat(idle.map(p => [p.name, p.gstin || '', 'Your list', 0, 0, 0, '']))];
  const gst = m => m ? (m.gstin ? '<span class="mg-mono">' + escapeHtml(m.gstin) + '</span>' : '<span class="mg-muted">—</span>') : '<span class="mg-muted" title="Not in your ' + who.toLowerCase() + ' list yet">Not saved</span>';
  host.innerHTML = mgPageHead({ group:'Parties', title:who + 's', scope:mgScopeText('Reconciled'),
      sub:'Everyone you ' + (dir === 'recv' ? 'invoice' : 'buy from') + ': your saved ' + who.toLowerCase() + 's, and anyone with an open ' + (dir === 'recv' ? 'invoice' : 'bill') + ' in a connected source.',
      actions:mgExportBtn('mgExport-' + page) + mgBtn('New ' + who.toLowerCase(), 'data-party-new="' + dir + '"', true) }) +
    mgSum([[who + 's', String(all.length + master.filter(p => !listed.has(normPartyName(p.name))).length)], ['Outstanding', fmtINR(all.reduce((t, g) => t + (Number(g.amount) || 0), 0), 'tile')],
      ['Overdue', fmtINR(all.reduce((t, g) => t + (Number(g.overdue) || 0), 0), 'tile'), all.some(g => g.overdue > 0) ? 'bad' : ''], ['Sources disagree', String(all.filter(g => g.status === 'conflict').length), all.some(g => g.status === 'conflict') ? 'bad' : '']]) +
    '<div class="mg-toolbar"><input class="mg-search" type="search" placeholder="Find a ' + who.toLowerCase() + ' or GSTIN" value="' + escapeHtml(mgMoneyQ) + '" data-money-q>' +
      [['all', 'All', all.length + master.filter(p => !listed.has(normPartyName(p.name))).length], ['overdue', 'Overdue', all.filter(PF.overdue).length], [third[0], third[1], all.filter(third[2]).length]].map(x =>
        '<button type="button" class="mg-pill' + (pf === x[0] ? ' on' : '') + '" data-party-filter="' + x[0] + '" data-dir="' + dir + '" aria-pressed="' + (pf === x[0]) + '">' + x[1] + '<b>' + x[2] + '</b></button>').join('') +
      '<span class="mg-count">' + count + ' ' + who.toLowerCase() + (count === 1 ? '' : 's') + '</span></div>' +
    (count ? '<div class="mg-panel mg-gridwrap mg-bleed"><table class="mg-grid comfy mg-rows2"><thead><tr><th>' + who + '</th><th>GSTIN</th><th>Sources</th><th class="r">Open</th><th class="r">Outstanding (₹)</th><th class="r">Overdue (₹)</th><th>Oldest</th><th>Agreement</th></tr></thead><tbody>' +
      groups.map(g => '<tr class="mg-click" data-open-party="' + escapeHtml(g.key) + '" data-dir="' + dir + '"><td>' + mgWho(g.party) + '</td><td>' + gst(masterOf(g)) + '</td><td><span class="mg-srcs">' + g.sources.map(mgLogo).join('') + '</span></td><td class="r" data-l="Open">' + g.invoices + '</td><td class="r mg-amt">' + mgNum(g.amount) + '</td>' +
        '<td data-l="Overdue" class="r' + (g.overdue ? ' mg-diff' : ' mg-muted') + '">' + (g.overdue ? mgNum(g.overdue) : '0') + '</td><td>' + mgStatusBadge(g.oldestDays, dir) + '</td><td>' + mgAgreeBadge(g) + '</td></tr>').join('') +
      idle.map(p => '<tr class="mg-click" data-open-master="' + escapeHtml(p.id) + '"><td>' + mgWho(p.name) + '</td><td>' + gst(p) + '</td><td><span class="mg-master-tag">Your list</span></td><td class="r mg-muted">0</td><td class="r mg-muted">—</td><td class="r mg-muted">—</td><td><span class="mg-bdg">No open ' + (dir === 'recv' ? 'invoices' : 'bills') + '</span></td><td></td></tr>').join('') +
      '</tbody></table></div>'
    : '<div class="mg-panel mg-empty-panel"><h2>' + (q ? 'No ' + who.toLowerCase() + ' matches “' + escapeHtml(mgMoneyQ) + '”' : 'No ' + who.toLowerCase() + 's yet') + '</h2><p>Add one here, or they appear on their own once a connected source or an import has an open ' + (dir === 'recv' ? 'invoice' : 'bill') + ' for them.</p>' +
      mgBtn('New ' + who.toLowerCase(), 'data-party-new="' + dir + '"' + (q ? ' data-party-name="' + escapeHtml(mgMoneyQ.trim()) + '"' : ''), true) + '</div>');
}

/* ---------- GST and tax ---------- */
function mgRenderGst(){
  const host = document.getElementById('view-gst'); if(!host) return;
  const s = (snapshots || [])[0] || null, p0 = (snapshots || [])[1] || null;
  let z = null; try { z = zohoConnected && zohoVitals ? zohoVitals : null; } catch(e){}
  // GSTR-2B is fail-closed on the server (api/_lib/gstr2bGate.js): gst_leakage comes back null with
  // gstr2b.available === false until it has really been read. Show "Not available", never ₹0.
  const g = z && z.gst_leakage && z.gst_leakage.total_leakage != null ? z.gst_leakage : null;
  const g2bOff = !!z && !g;
  const g2bWhy = g2bOff ? ((z.gstr2b && z.gstr2b.message) || 'GSTR-2B has not been read from Zoho Books yet.') : '';
  const vendors = (g && z.gst_top_at_risk_vendors) || [];
  let acts = []; try { acts = ((agentActions && agentActions.actions) || []).filter(a => a.kind === 'itc_risk'); } catch(e){}
  const tiles = '<div class="mg-tiles four">' +
    (() => { const G = mgGstFig(s, 'gst_payable');
      return mgTile({ label:'GST payable this month', value:G.known ? fmtINR(G.v, 'tile') : 'n/a', full:G.known ? fmtINR(G.v) : '', delta:G.known && p0 && mgGstFig(p0, 'gst_payable').known ? mgPct(G.v, Number(p0.gst_payable)) : null, goodUp:false, src:G.src, go:'gst' }); })() +
    (() => { const L = mgGstFig(s, 'gst_leak');
      return mgTile({ label:'Input credit at risk', value:g ? fmtINR(g.total_leakage, 'tile') : (L.known ? fmtINR(L.v, 'tile') : 'Not available'), full:g ? fmtINR(g.total_leakage) : '', note:vendors.length ? vendors.length + ' vendor' + (vendors.length === 1 ? '' : 's') + ' behind it' : (g2bOff && !L.known ? g2bWhy : ''), src:g ? 'GSTR-2B against Zoho Books' : L.src, go:'gst' }); })() +
    mgTile({ label:'Vendors not filed', value:g ? String(g.vendors_not_filed || 0) : 'Not available', note:g ? 'GSTR-1 for ' + (g.filing_period || 'this period') : '', src:g ? 'GSTR-2B against Zoho Books' : (g2bOff ? 'GSTR-2B not read yet' : 'Needs Zoho Books'), go:'gst' }) +
    mgTile({ label:'Share of ITC at risk', value:g && g.leakage_pct != null ? Number(g.leakage_pct).toFixed(1) + '%' : 'Not available', note:g ? 'of input credit claimed' : '', src:g ? 'GSTR-2B against Zoho Books' : (g2bOff ? 'GSTR-2B not read yet' : 'Needs Zoho Books'), go:'gst' }) + '</div>';
  host.innerHTML = mgPageHead({ group:'Money', title:'GST and tax', scope:mgScopeText(g ? 'Zoho Books' : 'Reconciled'), sub:'GSTR-2B against your books, and the input credit at risk vendor by vendor.' }) + tiles +
    '<div class="mg-panel"><div class="mg-panel-h"><h2>Input credit at risk, by vendor</h2><span class="mg-aside">' + (g ? escapeHtml('Filing period ' + (g.filing_period || '')) : '') + '</span></div>' +
    (vendors.length ? '<div class="mg-gridwrap"><table class="mg-grid comfy"><thead><tr><th>Vendor</th><th>GSTIN</th><th class="r">At risk (₹)</th></tr></thead><tbody>' +
      vendors.map(v => '<tr><td>' + escapeHtml(v.vendor_name || '—') + '</td><td class="mg-mono">' + escapeHtml(v.vendor_gstin || '') + '</td><td class="r">' + mgNum(v.at_risk) + '</td></tr>').join('') + '</tbody></table></div>'
      : '<div class="mg-empty">' + (g ? 'No vendor has credit at risk this period.' : z ? 'Input credit at risk is not available. ' + escapeHtml(g2bWhy) : 'Connect Zoho Books to match GSTR-2B against your books.') + '</div>') + '</div>' +
    (acts.length ? '<div class="mg-panel"><div class="mg-panel-h"><h2>Waiting on your decision</h2><button class="mg-link mg-aside" type="button" data-go-page="inbox">Open in Inbox →</button></div>' +
      acts.map(a => '<div class="mg-li"><div><div class="mg-li-t">' + escapeHtml(a.title) + '</div><div class="mg-li-s">' + escapeHtml(a.rationale || '') + '</div></div><div class="mg-li-a">' + escapeHtml(fmtINR(a.amount)) + '</div></div>').join('') + '</div>' : '');
}

/* ---------- Audit log (ledger_events: every add, settle, delete, import) ---------- */
let mgAuditLoading = false;
function mgRenderAudit(){
  const host = document.getElementById('view-audit'); if(!host) return;
  const ev = (typeof ledgerEvents !== 'undefined' && ledgerEvents) || [];
  if(!ev.length && !mgAuditLoading && typeof loadLedgerEvents === 'function' && currentUser){
    mgAuditLoading = true;
    loadLedgerEvents().then(r => { ledgerEvents = r || []; mgAuditLoading = false; if(mgCurrentView === 'audit') mgRenderAudit(); }).catch(() => { mgAuditLoading = false; });
  }
  const q = mgMoneyQ.trim().toLowerCase();
  // Who did it (ledger_events.actor_name + channel, 2026-09-30). Older rows
  // were written before this was recorded.
  const CH = { app:'in the app', voice:'by voice', whatsapp:'on WhatsApp', agent:'by an agent', import:'by import', claude:'in Claude' };
  const who = e => e.actor_name ? e.actor_name + (e.channel && CH[e.channel] ? ' · ' + CH[e.channel] : '') : '—';
  const isTeam = e => e.entity_type === 'person';
  const searched = ev.filter(e => !q || [e.party_name, e.event, e.entity_type, e.note, e.source, e.actor_name].join(' ').toLowerCase().includes(q));
  const rows = searched.filter(e => mgAuditFilter === 'team' ? isTeam(e) : mgAuditFilter === 'ledger' ? !isTeam(e) : true);
  const PERSON = { invited:'Invited', joined:'Joined', role_changed:'Changed the role of', access_changed:'Changed the access of', suspended:'Suspended', restored:'Restored', removed:'Removed', invite_cancelled:'Cancelled the invite for', whatsapp_linked:'Linked WhatsApp for' };
  const what = e => e.entity_type === 'person' ? (PERSON[e.event] || e.event) :
    ({ settled:'Settled', deleted:'Deleted', created:'Added', imported:'Imported', updated:'Changed' }[e.event] || e.event || '—') + ' ' + (e.entity_type || '');
  host.__csv = [['When', 'Who', 'Event', 'Party', 'Amount (INR)', 'Source', 'Note'], rows.map(e => [e.created_at, who(e), what(e), e.party_name || '', e.amount != null ? Math.round(e.amount) : '', e.source || '', e.note || ''])];
  host.innerHTML = mgPageHead({ group:'Admin', title:'Audit log', sub:'Every change to your ledger and your team: what, when, who, and where it came from.', actions:mgExportBtn('mgExport-audit') }) +
    '<div class="mg-toolbar"><input class="mg-search" type="search" placeholder="Find an entry" value="' + escapeHtml(mgMoneyQ) + '" data-money-q>' +
      [['all', 'All', searched.length], ['ledger', 'Ledger', searched.filter(e => !isTeam(e)).length], ['team', 'Team', searched.filter(isTeam).length]].map(x =>
        '<button type="button" class="mg-pill' + (mgAuditFilter === x[0] ? ' on' : '') + '" data-audit-filter="' + x[0] + '" aria-pressed="' + (mgAuditFilter === x[0]) + '">' + x[1] + '<b>' + x[2] + '</b></button>').join('') +
      '<span class="mg-count">' + rows.length + ' entries</span></div>' +
    (rows.length ? '<div class="mg-panel mg-gridwrap mg-bleed"><table class="mg-grid mg-wrapcells mg-rows2"><thead><tr><th>When</th><th>Who</th><th>Event</th><th>Party</th><th class="r">Amount (₹)</th><th>Source</th><th>Note</th></tr></thead><tbody>' +
      rows.map(e => '<tr><td class="mg-mono">' + escapeHtml(e.created_at ? fmtDate(e.created_at) : '') + '</td><td>' + escapeHtml(who(e)) + '</td><td>' + escapeHtml(what(e)) + '</td><td>' + escapeHtml(e.party_name || '—') + '</td><td class="r mg-amt">' + (e.amount != null ? mgNum(e.amount) : '') + '</td><td>' + escapeHtml(e.source || '') + '</td><td class="mg-muted">' + escapeHtml(e.note || '') + '</td></tr>').join('') +
      '</tbody></table></div>' : '<div class="mg-panel mg-empty-panel"><h2>' + (mgAuditLoading ? 'Loading…' : 'No changes recorded yet') + '</h2><p>Adding, settling, deleting or importing an entry, and every change to who can sign in, is recorded here.</p></div>');
}

document.addEventListener('click', e => {
  const pf = e.target.closest('[data-party-filter]');
  if(pf){ mgPartyFilter[pf.dataset.dir] = pf.dataset.partyFilter; mgRenderParties(pf.dataset.dir); return; }
  const af = e.target.closest('[data-audit-filter]');
  if(af){ mgAuditFilter = af.dataset.auditFilter; mgRenderAudit(); }
});

/* ---------- notifications (source health + waiting items) ---------- */
function mgNotifications(){
  const out = [];
  try { if(typeof mgChan !== 'undefined' && mgChan) mgChan.channels.filter(c => c.status === 'failing').forEach(c => out.push({ t:(typeof mgChanFailText === 'function' ? mgChanFailText(c) : c.label + ': ' + c.detail), go:'channel-health', warn:true })); } catch(e){}
  ['razorpay', 'cashfree', 'zoho', 'tally', 'odoo'].forEach(k => {
    const h = mgSourceHealth(k);
    if(h.on && h.warn) out.push({ t:(MG_SRC_NAME[k] || MG_SRC_LABEL[k] || k) + ': ' + h.text, go:'sources', warn:true });
  });
  try { const t = agentQueueTotals(); if(t.total) out.push({ t:t.total + ' item' + (t.total === 1 ? '' : 's') + ' waiting in your Inbox', go:'inbox' }); } catch(e){}
  return out;
}
function mgRenderNotifications(){
  const n = mgNotifications();
  const dot = document.getElementById('mgBellDot'); if(dot) dot.classList.toggle('hidden', !n.length);
  const pop = document.getElementById('mgBellPop');
  if(pop) pop.innerHTML = '<h6>Notifications</h6>' + (n.length ? n.map(x => '<button class="mg-opt" type="button" data-go="' + x.go + '"><span' + (x.warn ? ' style="color:var(--warn)"' : '') + '>' + escapeHtml(x.t) + '</span></button>').join('') : '<div class="mg-note">You’re all caught up.</div>');
  const ic = document.getElementById('mgInboxCount');
  if(ic){ let t = 0; try { t = agentQueueTotals().total; } catch(e){} ic.textContent = t ? String(t) : ''; ic.classList.toggle('hidden', !t); }
}

/* ---------- page registry + events ---------- */
const MG_OWN_RENDER = {
  home:mgRenderHome, receivables:() => mgRenderMoney('recv'), payables:() => mgRenderMoney('pay'),
  customers:() => mgRenderParties('recv'), vendors:() => mgRenderParties('pay'), gst:mgRenderGst, audit:mgRenderAudit,
  cash:() => mgRenderCash(), cfopack:() => mgRenderPack()
};
function mgRenderOwn(page){ const f = MG_OWN_RENDER[page]; if(f){ try { f(); } catch(e){ console.error('[margyn] render ' + page, e); } } }
document.addEventListener('click', async e => {
  const t = e.target;
  const go = t.closest('[data-go-page]');
  if(go){ mgGo(go.dataset.goPage); return; }
  const cmp = t.closest('[data-compare]');
  if(cmp){ mgMoneySrc = 'compare'; mgMoneyAge = null; mgGo(cmp.dataset.compare); return; }
  const mode = t.closest('[data-money-mode]');
  if(mode){
    const m = mode.dataset.moneyMode, dir = mgCurrentView === 'payables' ? 'pay' : 'recv';
    mgMoneySrc = m === 'bysource' ? (mgMoneySources(dir)[0] || 'reconciled') : m; mgMoneyAge = null;
    mgRenderOwn(mgCurrentView); mgRefreshScope(); mgWriteHash(false); return;
  }
  const src = t.closest('[data-money-src]');
  if(src){ mgMoneySrc = src.dataset.moneySrc; mgRenderOwn(mgCurrentView); mgRefreshScope(); mgWriteHash(false); return; }
  const age = t.closest('[data-money-age]');
  if(age){ mgMoneyAge = age.dataset.moneyAge && mgMoneyAge !== age.dataset.moneyAge ? age.dataset.moneyAge : null; mgRenderOwn(mgCurrentView); return; }
  const exp = t.closest('[id^="mgExport-"]');
  if(exp){ const host = document.getElementById('view-' + mgCurrentView); if(host && host.__csv) mgCsv(mgCurrentView + '-' + mgTodayIST() + '.csv', host.__csv[0], host.__csv[1]); return; }
  const settle = t.closest('[data-money-settle]');
  if(settle){
    const host = document.getElementById('view-' + mgCurrentView), r = host && host.__rows && host.__rows[Number(settle.dataset.moneySettle)];
    if(!r || !r.r || !r.r.raw) return;
    const recv = mgCurrentView === 'receivables';
    const ok = await mgConfirm({ title:(recv ? 'Mark ' : 'Mark ') + r.party + (recv ? ' as received?' : ' as paid?'),
      body:'This records it as settled in Margyn and recalculates your figures. Your connected books are not changed.',
      effect:[[recv ? 'Customer' : 'Vendor', r.party], ['Amount', fmtINR(r.amount)]],
      tick:recv ? 'The money has reached the bank' : 'The payment has left the bank', confirmLabel:recv ? 'Mark received' : 'Mark paid' });
    if(!ok) return;
    await (recv ? ledgerSettleReceivable(r.r.raw) : ledgerSettlePayable(r.r.raw));
    mgRenderOwn(mgCurrentView);
  }
});
document.addEventListener('input', e => {
  if(!e.target.matches('[data-money-q]')) return;
  mgMoneyQ = e.target.value;
  const pos = e.target.selectionStart;
  mgRenderOwn(mgCurrentView);
  const again = document.querySelector('#view-' + mgCurrentView + ' [data-money-q]');
  if(again){ again.focus(); try { again.setSelectionRange(pos, pos); } catch(err){} }
});
