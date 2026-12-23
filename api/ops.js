/**
 * api/ops.js — Founder-only Ops Console v0 backend (2026-09-08-ops-console.sql).
 *
 * ONE Vercel function, dispatched by ?action= (Hobby-plan 12-function cap —
 * same reasoning as api/whatsapp.js / api/tally.js). Routes:
 *
 *   POST /api/ops?action=track                 (partner JWT)  write one product_event
 *   GET  /api/ops?action=partners              (ops allowlist) design-partner list
 *   GET  /api/ops?action=partner&userId=<id>   (ops allowlist) one partner deep dive
 *   PUT  /api/ops?action=note&userId=<id>      (ops allowlist) upsert ops_partner_notes
 *   GET  /api/ops?action=watch-log&day=<YYYY-MM-DD> (ops allowlist) every account's WhatsApp updates that day:
 *                                                             slot, sent / quiet / couldn't send, delivery. Statuses
 *                                                             only, never the message text.
 *   GET  /api/ops?action=metrics               (ops allowlist) ops_metrics aggregates, read as
 *                                                             ops_reader via OPS_METRICS_JWT
 *   POST /api/ops?action=waitlist              (public)       marketing-site waitlist signup
 *   POST /api/ops?action=preview-view          (public)       view log for the /preview investor film page
 *                                                             (served at /api/waitlist via rewrite)
 *   GET  /api/ops?action=cron-cfo-pack         (CRON_SECRET)  daily: email the monthly CFO pack to
 *                                                             accounts whose day has come
 *                                                             (&user_id=<id> one account, &force=1 ignore the day)
 *   POST /api/ops?action=cfo-pack-test         (user JWT)     email the pack to the signed-in user only
 *                                                             (see api/_lib/cfoPack.js)
 *   GET|POST /api/ops?action=team-*            (user JWT)     team logins: whoami, list, invite, revoke,
 *                                                             update, remove, join (see api/_lib/team.js)
 *   GET  /api/ops?action=investor-tenants      (ops allowlist) investor tenants + funnel: invite, first login,
 *                                                             preview watched, connect started, org picked,
 *                                                             first sync (api/_lib/investorFunnel.js)
 *   GET  /api/ops?action=investor-timeline&ref=<ref> (ops allowlist) one investor's timeline
 *   PUT  /api/ops?action=investor-tenant       (ops allowlist) { ref, user_id|null }: register an invite /
 *                                                             link a preview ref to a login (ops_investor_tenants)
 *   GET  /api/ops?action=event-schema          (ops allowlist) the event + property allowlist (eventSchema.js)
 *
 * AUTH
 *   - track: the partner user's own Supabase JWT (Authorization: Bearer ...).
 *   - everything else: the OPS_ADMIN gate below. If the caller is not a
 *     founder, we return 404 (NOT 403) so the surface is never advertised.
 *
 * OPS_ADMIN gate (either satisfies):
 *   - header  x-ops-secret: <OPS_ADMIN_SECRET>
 *   - Supabase JWT whose user id is in OPS_ADMIN_USER_IDS (comma-separated)
 *
 * Support mode / impersonation / partner data snapshot is OUT OF SCOPE for v0.
 * See the stub at the bottom of this file — do not build it here without a
 * fresh decision.
 *
 * Zero-npm: plain fetch() via the shared PostgREST helper.
 */

const {
  SUPABASE_URL,
  getUserFromRequest,
  selectRows,
  insertRows,
  updateRows,
  restRequest
} = require('./_lib/supabaseRest');
const team = require('./_lib/team');
const { track, ALLOWED_NAMES } = require('./_lib/track');
const waitlist = require('./_lib/waitlist');
const previewView = require('./_lib/previewView');
const cfoPack = require('./_lib/cfoPack');
const { EVENT_SCHEMA } = require('./_lib/eventSchema');
const investorFunnel = require('./_lib/investorFunnel');
const opsTeam = require('./_lib/opsTeam');

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const hoursSince = (t) => (t ? (Date.now() - new Date(t).getTime()) / 3600000 : Infinity);

/* ------------------------------------------------------------------ */
/* auth                                                                */
/* ------------------------------------------------------------------ */

async function isOpsAdmin(req) {
  const secret = req.headers['x-ops-secret'] || req.headers['X-Ops-Secret'];
  if (secret && process.env.OPS_ADMIN_SECRET && secret === process.env.OPS_ADMIN_SECRET) {
    return { ok: true, by: 'secret' };
  }
  const ids = (process.env.OPS_ADMIN_USER_IDS || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.length) {
    try {
      const user = await getUserFromRequest(req);
      if (user && ids.includes(user.id)) return { ok: true, by: user.email || user.id };
    } catch (err) {
      console.error('isOpsAdmin token check failed:', err && err.message);
    }
  }
  return { ok: false };
}

function notFound(res) {
  res.status(404).json({ error: 'Not found' });
}

/* ------------------------------------------------------------------ */
/* shared data loaders                                                 */
/* ------------------------------------------------------------------ */

// id -> email, via the GoTrue admin API (service-role). Best-effort: if it
// fails we just show user ids.
async function loadUserEmails(ids) {
  const map = {};
  try {
    let page = 1;
    for (;;) {
      const res = await fetch(
        `${SUPABASE_URL}/auth/v1/admin/users?page=${page}&per_page=200`,
        {
          headers: {
            apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
            Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`
          }
        }
      );
      if (!res.ok) break;
      const body = await res.json();
      const users = Array.isArray(body) ? body : (body.users || []);
      if (!users.length) break;
      for (const u of users) map[u.id] = u.email || null;
      if (users.length < 200) break;
      page += 1;
      if (page > 25) break;
    }
  } catch (err) {
    console.error('loadUserEmails failed:', err.message);
  }
  return ids ? Object.fromEntries(ids.map((i) => [i, map[i] || null])) : map;
}

const firstKey = (row, keys) => {
  for (const k of keys) if (row && row[k] != null) return row[k];
  return null;
};

// Normalise every connector table into { name, needs_reauth, last_success_at }.
function connectorRows({ credentials, zohoOrgs, shopifyStores, tallyInstalls }, userId) {
  const out = [];
  for (const r of credentials) {
    if (r.user_id !== userId) continue;
    if (r.disconnected_at) continue;
    out.push({
      name: r.connector_type,
      needs_reauth: !!r.needs_reauth,
      last_success_at: r.last_success_at || null,
      last_error_at: r.last_error_at || null
    });
  }
  for (const r of zohoOrgs) {
    if (r.user_id !== userId) continue;
    if (r.status && /disconnect|revok/i.test(r.status)) continue;
    out.push({
      name: 'zoho',
      needs_reauth: r.status === 'needs_reauth',
      last_success_at: firstKey(r, ['last_synced_at', 'last_sync_at', 'last_success_at', 'updated_at']),
      last_error_at: null
    });
  }
  for (const r of shopifyStores) {
    if (r.user_id !== userId) continue;
    if (r.status && /disconnect|revok/i.test(r.status)) continue;
    out.push({
      name: 'shopify',
      needs_reauth: !!(r.status && /reauth/i.test(r.status)),
      last_success_at: firstKey(r, ['last_synced_at', 'last_sync_at', 'last_success_at', 'updated_at']),
      last_error_at: null
    });
  }
  for (const r of tallyInstalls) {
    if (r.user_id !== userId) continue;
    if (r.status !== 'active') continue;
    out.push({
      name: 'tally',
      needs_reauth: false,
      last_success_at: r.last_sync_at || r.last_seen_at || null,
      last_error_at: null,
      agent_version: r.agent_version || null
    });
  }
  return out;
}

function countEvents(events, userId, name, sinceMs) {
  return events.filter((e) =>
    e.user_id === userId && e.name === name && new Date(e.at).getTime() >= sinceMs
  ).length;
}

/* ------------------------------------------------------------------ */
/* status / value pulse / suggested-next rules (encode exactly)        */
/* ------------------------------------------------------------------ */

/** Can Margyn reach this owner on WhatsApp, and has it? Yes / no and WhatsApp's own status; never the number. */
function whatsappState(phoneOnFile, sends) {
  const last = sends.slice().sort((a, b) => (a.sent_at < b.sent_at ? 1 : -1))[0];
  return { linked: !!phoneOnFile, messaged: !!last, last_status: last ? last.status || null : null, last_at: last ? last.sent_at : null };
}

function classify(p) {
  const conns = p.connectors;
  const hasConn = conns.length > 0;
  const lastSuccess = conns
    .map((c) => (c.last_success_at ? new Date(c.last_success_at).getTime() : 0))
    .reduce((a, b) => Math.max(a, b), 0);
  const syncAgeH = lastSuccess ? (Date.now() - lastSuccess) / 3600000 : Infinity;

  const reauth = conns.filter((c) => c.needs_reauth);
  const reauthAgeH = (c) => Math.min(hoursSince(c.last_error_at), hoursSince(c.last_success_at));
  const reauthOver = (h) => reauth.some((c) => reauthAgeH(c) > h || (!c.last_error_at && !c.last_success_at));

  const events7 = p.events_7d_total;
  const quietDays = p.last_active_at ? (Date.now() - new Date(p.last_active_at).getTime()) / DAY : Infinity;

  const mismatchesAccumulating = p.recon_open_mismatches > 0 && p.recon_cleared_7d === 0;
  const usageActive = p.ask_7d > 0 || p.whatsapp_in_7d > 0 || p.whatsapp_out_7d > 0 || p.reconcile_runs_7d > 0 || events7 > 0;
  const syncFlaky = hasConn && syncAgeH > 24 && syncAgeH <= 48;
  const syncHealthy = hasConn && syncAgeH <= 48 && reauth.length === 0;

  // ---- status (reliability-first) ----
  let status;
  if (
    reauthOver(72) ||
    (hasConn && syncAgeH > 48) ||
    (hasConn && lastSuccess === 0 && quietDays > 7)
  ) {
    status = 'red';
  } else if (
    reauthOver(24) ||
    (usageActive && syncFlaky) ||
    mismatchesAccumulating
  ) {
    status = 'yellow';
  } else if (syncHealthy) {
    status = 'green';
  } else {
    status = hasConn ? 'yellow' : 'red';
  }

  // ---- value_pulse ----
  let value_pulse;
  const askWaActive = p.ask_7d > 0 || p.whatsapp_in_7d > 0 || p.whatsapp_out_7d > 0;
  const connectOnlyQuiet14 =
    hasConn &&
    p.recon_runs_14d === 0 &&
    p.ask_14d === 0 &&
    p.whatsapp_14d === 0;
  if (syncHealthy && (p.recon_cleared_7d > 0 || askWaActive)) {
    value_pulse = 'green';
  } else if ((usageActive && syncFlaky) || mismatchesAccumulating) {
    value_pulse = 'yellow';
  } else if ((quietDays > 7 && !syncHealthy) || connectOnlyQuiet14) {
    value_pulse = 'red';
  } else {
    value_pulse = 'yellow';
  }

  // ---- suggested_next (first match wins) ----
  let suggested_next;
  const reauthConn = reauth[0];
  if (reauthConn) {
    suggested_next = `Reauth ${reauthConn.name}`;
  } else if (syncHealthy && p.whatsapp && !p.whatsapp.linked) {
    suggested_next = 'Ask them to add their WhatsApp number: Margyn can\'t message them yet';
  } else if (syncHealthy && p.reconcile_runs_7d === 0 && p.reconcile_summary_view_7d === 0) {
    suggested_next = 'Push recon onboarding — sync only so far';
  } else if (p.mismatch_opened_7d >= 3 && p.mismatch_resolved_marked_7d === 0) {
    suggested_next = 'Fix resolve/ignore UX — opens without closes';
  } else if (p.whatsapp_in_7d >= 3 && p.reconcile_summary_view_7d <= 1) {
    suggested_next = 'Invest in WhatsApp answers, not dashboard chrome';
  } else if (
    (p.tally_agent_sync_7d > 0 && p.zoho_idle) ||
    (p.zoho_active && p.tally_agent_sync_7d === 0 && conns.some((c) => c.name === 'tally'))
  ) {
    suggested_next = 'Books-source UX / active ledger picker';
  } else {
    suggested_next = 'Check-in call — ask what broke last week';
  }

  return { status, value_pulse, suggested_next };
}

/* ------------------------------------------------------------------ */
/* partners list                                                       */
/* ------------------------------------------------------------------ */

async function buildPartners() {
  const since30 = Date.now() - 30 * DAY;
  const [
    events, credentials, zohoOrgs, shopifyStores, tallyInstalls, findings, notes, profiles, waSends
  ] = await Promise.all([
    selectRows('product_events', `select=user_id,name,at&at=gte.${iso(since30)}&order=at.desc&limit=20000`).catch(() => []),
    selectRows('connector_credentials', 'select=*&limit=2000').catch(() => []),
    selectRows('zoho_organizations', 'select=*&limit=2000').catch(() => []),
    selectRows('shopify_stores', 'select=*&limit=2000').catch(() => []),
    selectRows('tally_installs', 'select=*&limit=2000').catch(() => []),
    selectRows('recon_findings', 'select=user_id,status,verified_at,updated_at,first_seen_at&limit=20000').catch(() => []),
    selectRows('ops_partner_notes', 'select=*&limit=2000').catch(() => []),
    selectRows('profiles', 'select=id,company_name,whatsapp_phone&limit=5000').catch(() => []),
    selectRows('wa_deliveries', `select=user_id,status,sent_at&sent_to=eq.owner&sent_at=gte.${iso(since30)}&order=sent_at.desc&limit=5000`).catch(() => [])
  ]);

  const ids = new Set();
  events.forEach((e) => ids.add(e.user_id));
  credentials.forEach((r) => { if (!r.disconnected_at) ids.add(r.user_id); });
  zohoOrgs.forEach((r) => ids.add(r.user_id));
  shopifyStores.forEach((r) => ids.add(r.user_id));
  tallyInstalls.forEach((r) => { if (r.status === 'active') ids.add(r.user_id); });
  notes.forEach((r) => ids.add(r.user_id));

  const idList = [...ids].filter(Boolean);
  const emails = await loadUserEmails(idList);
  const companyById = Object.fromEntries(profiles.map((p) => [p.id, p.company_name || null]));
  const phoneById = Object.fromEntries(profiles.map((p) => [p.id, !!p.whatsapp_phone]));   // yes / no only
  const noteById = Object.fromEntries(notes.map((n) => [n.user_id, n]));

  const tables = { credentials, zohoOrgs, shopifyStores, tallyInstalls };
  const now = Date.now();
  const s7 = now - 7 * DAY;
  const s14 = now - 14 * DAY;

  const rows = idList.map((uid) => {
    const connectors = connectorRows(tables, uid);
    const f = findings.filter((r) => r.user_id === uid);
    const recon_open_mismatches = f.filter((r) => r.status === 'mismatch').length;
    const recon_verified_7d = f.filter((r) => r.status === 'verified' && r.verified_at && new Date(r.verified_at).getTime() >= s7).length;
    const recon_cleared_7d = recon_verified_7d; // v0 proxy: a finding reaching 'verified' == cleared

    const evUser = events.filter((e) => e.user_id === uid);
    const lastEventAt = evUser.map((e) => e.at).sort().pop() || null;

    const c = (name, since) => countEvents(events, uid, name, since);
    const p = {
      user_id: uid,
      label: emails[uid] || companyById[uid] || uid,
      email: emails[uid] || null,
      company_name: companyById[uid] || null,
      connectors,
      whatsapp: whatsappState(phoneById[uid], waSends.filter((w) => w.user_id === uid)),
      last_active_at: lastEventAt,
      recon_open_mismatches,
      recon_verified_7d,
      recon_cleared_7d,
      whatsapp_in_7d: c('whatsapp_inbound', s7),
      whatsapp_out_7d: c('whatsapp_outbound', s7) + c('watch_sent', s7),
      ask_7d: c('ask_message_sent', s7),
      reconcile_runs_7d: c('reconcile_run', s7),
      reconcile_summary_view_7d: c('reconcile_summary_view', s7),
      mismatch_opened_7d: c('mismatch_opened', s7),
      mismatch_resolved_marked_7d: c('mismatch_resolved_marked', s7),
      tally_agent_sync_7d: c('tally_agent_sync', s7),
      events_7d_total: evUser.filter((e) => new Date(e.at).getTime() >= s7).length,
      recon_runs_14d: c('reconcile_run', s14),
      ask_14d: c('ask_message_sent', s14),
      whatsapp_14d: c('whatsapp_inbound', s14) + c('whatsapp_outbound', s14) + c('watch_sent', s14),
      zoho_active: connectors.some((x) => x.name === 'zoho'),
      zoho_idle: connectors.some((x) => x.name === 'zoho') && c('reconcile_run', s7) === 0,
      note_preview: noteById[uid] ? String(noteById[uid].note || '').slice(0, 80) : null
    };
    const verdict = classify(p);
    return {
      user_id: p.user_id,
      label: p.label,
      email: p.email,
      company_name: p.company_name,
      status: verdict.status,
      value_pulse: verdict.value_pulse,
      suggested_next: verdict.suggested_next,
      last_active_at: p.last_active_at,
      connectors: connectors.map((x) => ({ name: x.name, needs_reauth: x.needs_reauth, last_success_at: x.last_success_at, agent_version: x.agent_version || null })),
      whatsapp: p.whatsapp,
      recon_open_mismatches: p.recon_open_mismatches,
      recon_verified_7d: p.recon_verified_7d,
      recon_cleared_7d: p.recon_cleared_7d,
      whatsapp_in_7d: p.whatsapp_in_7d,
      whatsapp_out_7d: p.whatsapp_out_7d,
      ask_7d: p.ask_7d,
      reconcile_runs_7d: p.reconcile_runs_7d,
      note_preview: p.note_preview
    };
  });

  const rank = { red: 0, yellow: 1, green: 2 };
  rows.sort((a, b) =>
    (rank[a.status] - rank[b.status]) ||
    (new Date(b.last_active_at || 0) - new Date(a.last_active_at || 0))
  );
  return rows;
}

/* ------------------------------------------------------------------ */
/* one partner deep dive                                               */
/* ------------------------------------------------------------------ */

async function buildPartnerDetail(userId) {
  const now = Date.now();
  const [events, credentials, zohoOrgs, shopifyStores, tallyInstalls, findings, notes, profiles, logs, waSends] =
    await Promise.all([
      selectRows('product_events', `select=name,at,props&user_id=eq.${userId}&order=at.desc&limit=2000`).catch(() => []),
      selectRows('connector_credentials', `select=*&user_id=eq.${userId}`).catch(() => []),
      selectRows('zoho_organizations', `select=*&user_id=eq.${userId}`).catch(() => []),
      selectRows('shopify_stores', `select=*&user_id=eq.${userId}`).catch(() => []),
      selectRows('tally_installs', `select=*&user_id=eq.${userId}`).catch(() => []),
      selectRows('recon_findings', `select=*&user_id=eq.${userId}&order=first_seen_at.asc&limit=5000`).catch(() => []),
      selectRows('ops_partner_notes', `select=*&user_id=eq.${userId}`).catch(() => []),
      selectRows('profiles', `select=id,company_name,whatsapp_phone&id=eq.${userId}`).catch(() => []),
      selectRows('connector_logs', `select=connector_type,operation,status,error_message,created_at&user_id=eq.${userId}&order=created_at.desc&limit=25`).catch(() => []),
      selectRows('wa_deliveries', `select=status,sent_at&user_id=eq.${userId}&sent_to=eq.owner&order=sent_at.desc&limit=1`).catch(() => [])
    ]);
  const whatsapp = whatsappState(profiles[0] && profiles[0].whatsapp_phone, waSends);

  const emails = await loadUserEmails([userId]);
  const connectors = connectorRows({ credentials, zohoOrgs, shopifyStores, tallyInstalls }, userId);

  const countBy = (sinceMs) => {
    const o = {};
    for (const n of ALLOWED_NAMES) o[n] = 0;
    for (const e of events) {
      if (new Date(e.at).getTime() >= sinceMs && o[e.name] != null) o[e.name] += 1;
    }
    return o;
  };

  const activeDays = new Set(
    events.filter((e) => new Date(e.at).getTime() >= now - 30 * DAY)
      .map((e) => new Date(e.at).toISOString().slice(0, 10))
  ).size;

  // time-to-first-mismatch: earliest connector connect -> earliest mismatch finding
  const connectAts = [
    ...credentials.map((r) => r.created_at),
    ...zohoOrgs.map((r) => firstKey(r, ['connected_at', 'created_at'])),
    ...shopifyStores.map((r) => firstKey(r, ['connected_at', 'created_at'])),
    ...tallyInstalls.map((r) => r.created_at)
  ].filter(Boolean).sort();
  const firstConnect = connectAts[0] || null;
  const firstMismatch = findings
    .filter((r) => r.status === 'mismatch')
    .map((r) => r.first_seen_at).filter(Boolean).sort()[0] || null;
  const timeToFirstMismatchHours =
    firstConnect && firstMismatch
      ? Math.max(0, Math.round((new Date(firstMismatch) - new Date(firstConnect)) / 3600000))
      : null;

  const lastSuccess = connectors
    .map((c) => (c.last_success_at ? new Date(c.last_success_at).getTime() : 0))
    .reduce((a, b) => Math.max(a, b), 0);

  return {
    user_id: userId,
    label: emails[userId] || (profiles[0] && profiles[0].company_name) || userId,
    email: emails[userId] || null,
    company_name: (profiles[0] && profiles[0].company_name) || null,
    health: {
      whatsapp,
      connectors: connectors.map((c) => ({
        name: c.name,
        agent_version: c.agent_version || null,
        needs_reauth: c.needs_reauth,
        last_success_at: c.last_success_at,
        days_since_last_sync: c.last_success_at
          ? Math.round((now - new Date(c.last_success_at).getTime()) / DAY)
          : null
      })),
      days_since_any_sync: lastSuccess ? Math.round((now - lastSuccess) / DAY) : null,
      recent_track_errors: logs.filter((l) => l.status && /error|fail/i.test(l.status)).slice(0, 10)
    },
    usage: {
      by_name_7d: countBy(now - 7 * DAY),
      by_name_30d: countBy(now - 30 * DAY),
      unique_active_days_30d: activeDays
    },
    outcomes: {
      recon_open_mismatches: findings.filter((r) => r.status === 'mismatch').length,
      recon_verified_total: findings.filter((r) => r.status === 'verified').length,
      recon_verified_7d: findings.filter((r) => r.status === 'verified' && r.verified_at && new Date(r.verified_at).getTime() >= now - 7 * DAY).length,
      first_connect_at: firstConnect,
      first_mismatch_at: firstMismatch,
      time_to_first_mismatch_hours: timeToFirstMismatchHours
    },
    timeline: events.slice(0, 50).map((e) => ({ name: e.name, at: e.at, props: e.props || {} })),
    note: notes[0] ? notes[0].note : '',
    note_updated_at: notes[0] ? notes[0].updated_at : null,
    note_updated_by: notes[0] ? notes[0].updated_by : null,
    suggested_next: (() => {
      // reuse list-level classifier on a compact projection
      const s7 = now - 7 * DAY, s14 = now - 14 * DAY;
      const c7 = countBy(s7);
      const p = {
        connectors, whatsapp,
        last_active_at: events[0] ? events[0].at : null,
        recon_open_mismatches: findings.filter((r) => r.status === 'mismatch').length,
        recon_cleared_7d: findings.filter((r) => r.status === 'verified' && r.verified_at && new Date(r.verified_at).getTime() >= s7).length,
        whatsapp_in_7d: c7.whatsapp_inbound, whatsapp_out_7d: c7.whatsapp_outbound + (c7.watch_sent || 0),
        ask_7d: c7.ask_message_sent, reconcile_runs_7d: c7.reconcile_run,
        reconcile_summary_view_7d: c7.reconcile_summary_view,
        mismatch_opened_7d: c7.mismatch_opened, mismatch_resolved_marked_7d: c7.mismatch_resolved_marked,
        tally_agent_sync_7d: c7.tally_agent_sync,
        events_7d_total: Object.values(c7).reduce((a, b) => a + b, 0),
        recon_runs_14d: countBy(s14).reconcile_run,
        ask_14d: countBy(s14).ask_message_sent,
        whatsapp_14d: countBy(s14).whatsapp_inbound + countBy(s14).whatsapp_outbound + (countBy(s14).watch_sent || 0),
        zoho_active: connectors.some((x) => x.name === 'zoho'),
        zoho_idle: connectors.some((x) => x.name === 'zoho') && c7.reconcile_run === 0
      };
      return classify(p);
    })()
  };
}

/* ------------------------------------------------------------------ */
/* ops_metrics — read as the restricted ops_reader role                */
/* ------------------------------------------------------------------ */

// Deliberately NOT restRequest(): that helper authenticates as service-role.
// This path uses the OPS_METRICS_JWT (role=ops_reader, 2026-09-21-ops-metrics.sql),
// so Postgres itself limits it to aggregates — it cannot read any raw table
// even if this code is wrong.
/**
 * Margyn Watch's day across all accounts (margynWatch.logRun rows + wa_deliveries). What went out, when, whether
 * WhatsApp delivered it, and why a slot stayed quiet. No message text or headline leaves this function.
 */
/** The test bank through the real reader; the result is kept (reader_log kind 'eval') for the Ops Console. */
async function runReaderEval() {
  const out = await require('./_lib/readerBank').run({ selectRows });
  console.log('[reader-eval]', out.right + '/' + out.total, 'right,', out.wrong, 'wrong,', out.ai_down, 'AI down; rules alone', out.rules_only_right);
  await insertRows('reader_log', [{ kind: 'eval', mode: 'eval', surface: 'eval', message: out.right + '/' + out.total + ' right', act: 'eval', context: out }]).catch(() => {});
  return out;
}

/** Last 14 days of reader_log, as counts. { ready, reads, agreed, asked, by:{}, acts:{}, disagreements:[{rules, ai, n}], cant_do:[{what, n, last}] } */
async function buildUnderstanding() {
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  let rows;
  try {
    rows = await selectRows('reader_log', `select=surface,mode,kind,rules_wish,ai_wish,act,by,agreed,message,created_at&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=5000`);
  } catch (e) { return { ready: false }; }
  const reads = rows.filter((r) => r.kind !== 'cant_do' && r.kind !== 'eval');
  let lastEval = null;
  try {
    const ev = await selectRows('reader_log', 'select=context,created_at&kind=eq.eval&order=created_at.desc&limit=2');
    if (ev[0]) lastEval = Object.assign({}, ev[0].context, { at: ev[0].created_at, previous: ev[1] && ev[1].context ? ev[1].context.right + '/' + ev[1].context.total : null });
  } catch (e) { /* none yet */ }
  const count = (xs, f) => xs.reduce((m, x) => { const k = f(x); if (k) m[k] = (m[k] || 0) + 1; return m; }, {});
  const dis = count(reads.filter((r) => r.ai_wish && r.rules_wish && r.ai_wish !== r.rules_wish), (r) => r.rules_wish + ' → ' + r.ai_wish);
  const newPhrasing = reads.filter((r) => r.ai_wish && !r.rules_wish && !['question', 'other', 'small_talk', 'request_change'].includes(r.ai_wish)).length;
  const cant = {};
  for (const r of rows.filter((x) => x.kind === 'cant_do')) {
    const k = String(r.message || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!k) continue;
    cant[k] = cant[k] || { what: r.message, n: 0, last: r.created_at };
    cant[k].n++;
  }
  return {
    ready: true, days: 14, reads: reads.length,
    with_ai: reads.filter((r) => r.ai_wish).length,
    agreed: reads.filter((r) => r.agreed).length,
    new_phrasings: newPhrasing,
    asked: reads.filter((r) => r.act === 'ask').length,
    by: count(reads, (r) => r.by), acts: count(reads, (r) => r.act), surfaces: count(reads, (r) => r.surface),
    disagreements: Object.entries(dis).map(([k, n]) => ({ pair: k, n })).sort((a, b) => b.n - a.n).slice(0, 15),
    cant_do: Object.values(cant).sort((a, b) => b.n - a.n).slice(0, 30),
    eval: lastEval
  };
}

/** Why an account with books connected isn't getting Margyn's updates (null = nothing in the way). Pure. */
function updatesSetup(profile) {
  if (!profile || !profile.whatsapp_phone) return 'No WhatsApp number on the account yet';
  const w = (profile.preferences && profile.preferences.margyn_watch) || {};
  if (w.mode === 'on') return null;
  return w.mode === 'preview' ? 'Preview only: updates go to the test phone' : w.changed_at ? 'Updates switched off' : 'Number added; updates not switched on yet';
}

async function buildFigures() {
  const [t, z, o] = await Promise.all([
    selectRows('tally_installs', 'select=user_id&status=eq.active&limit=500').catch(() => []),
    selectRows('zoho_organizations', 'select=user_id&status=eq.active&limit=500').catch(() => []),
    selectRows('connector_credentials', 'select=user_id&connector_type=eq.odoo&disconnected_at=is.null&limit=500').catch(() => [])
  ]);
  const ids = [...new Set([].concat(t, z, o).map((r) => r.user_id).filter(Boolean))];
  const FC = require('./_lib/figureCheck');
  const [rows, profiles, emails] = await Promise.all([FC.forOps(ids),
    ids.length ? selectRows('profiles', `select=id,company_name&id=in.(${ids.join(',')})`).catch(() => []) : [], loadUserEmails(ids)]);
  const name = Object.fromEntries(profiles.map((p) => [p.id, p.company_name]));
  return { accounts: rows.map((r) => Object.assign({ label: name[r.user_id] || emails[r.user_id] || r.user_id }, r)), not_provable: FC.NOT_PROVABLE };
}

async function buildWatchLog(day) {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? day : new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const rows = await selectRows('margyn_signals', `select=user_id,detail&kind=eq.watch_run&key=like.${encodeURIComponent('run:' + d + ':*')}&limit=5000`).catch(() => []);
  const runs = rows.map((r) => { try { return Object.assign({ user_id: r.user_id }, JSON.parse(r.detail)); } catch (e) { return null; } }).filter(Boolean);
  const ids = [...new Set(runs.map((r) => r.message_id).filter(Boolean))];
  const dl = ids.length ? await selectRows('wa_deliveries', `select=message_id,status,error,delivered_at,read_at&message_id=in.(${ids.map((x) => '"' + String(x).replace(/"/g, '') + '"').join(',')})`).catch(() => null) : [];
  const byMsg = new Map((dl || []).map((x) => [x.message_id, x]));
  // Every account with books connected, not only those a run has reached: a customer who connected after the last
  // slot was missing from the table (Hind shoe co, 22 Dec 2026).
  const books = d === new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10) ? await Promise.all([
    selectRows('tally_installs', 'select=user_id&status=eq.active&limit=500').catch(() => []),
    selectRows('zoho_organizations', 'select=user_id&status=eq.active&limit=500').catch(() => []),
    selectRows('connector_credentials', 'select=user_id&connector_type=eq.odoo&disconnected_at=is.null&limit=500').catch(() => [])
  ]) : [];
  const users = [...new Set(runs.concat(...books).map((r) => r.user_id).filter(Boolean))];
  const [profiles, emails] = await Promise.all([
    users.length ? selectRows('profiles', `select=id,company_name,whatsapp_phone,preferences&id=in.(${users.join(',')})`).catch(() => null) : [],
    loadUserEmails(users)
  ]);
  const profById = Object.fromEntries((profiles || []).map((p) => [p.id, p]));
  const company = Object.fromEntries((profiles || []).map((p) => [p.id, p.company_name]));
  // New accounts Margyn has never messaged: Ops offers to send their first message now.
  const never = new Set();
  if (books.length) {
    const recent = await require('./_lib/margynWatch').newAccounts().catch(() => new Set());
    await Promise.all(users.filter((u) => recent.has(u)).slice(0, 50).map(async (u) => {
      const to = String((profById[u] && profById[u].whatsapp_phone) || '').replace(/\D/g, '');
      if (!to) return;
      const had = await selectRows('wa_deliveries', `select=message_id&to_phone=eq.${to}&limit=1`).catch(() => null);
      if (had && !had.length) never.add(u);
    }));
  }
  const accounts = users.map((u) => {
    const slots = {};
    for (const r of runs.filter((x) => x.user_id === u)) {
      const del = r.message_id ? byMsg.get(r.message_id) : null;
      slots[r.slot] = {
        outcome: r.outcome, at: r.at, mode: r.mode || null, via: r.via || null, to: r.to || null, points: r.points || 0,
        reason: r.outcome === 'sent' ? null : (r.reason || null),
        delivery: del ? del.status : (r.message_id ? (dl === null ? 'untracked' : 'waiting') : null), delivery_error: del ? del.error || null : null
      };
    }
    return { user_id: u, label: company[u] || emails[u] || u, slots, setup: profiles ? updatesSetup(profById[u]) : null, first_message_due: never.has(u) };
  }).sort((a, b) => String(a.label).localeCompare(String(b.label)));
  return { day: d, delivery_tracking: dl !== null, accounts };
}

async function loadOpsMetrics() {
  const jwt = process.env.OPS_METRICS_JWT;
  if (!jwt) return { configured: false, rows: [] };
  const since = new Date(Date.now() - 14 * DAY).toISOString().slice(0, 10);
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/ops_metrics_all?select=*&metric_date=gte.${since}&order=metric_date.desc&limit=5000`,
    { headers: { apikey: process.env.SUPABASE_ANON_KEY || jwt, Authorization: `Bearer ${jwt}` } }
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`ops_metrics_all ${res.status}: ${detail.slice(0, 200)}`);
  }
  const all = await res.json();
  // latest row per account + a 14-day verified-coverage trend
  const byUser = {};
  for (const r of all) {
    if (!byUser[r.user_id]) byUser[r.user_id] = { latest: r, coverage_trend: [] };
    byUser[r.user_id].coverage_trend.push({ date: r.metric_date, pct: r.verified_coverage_pct });
  }
  const rows = Object.values(byUser).map((u) => ({ ...u.latest, coverage_trend: u.coverage_trend.reverse() }));
  return { configured: true, rows };
}

/* ------------------------------------------------------------------ */
/* investor tenants — funnel + timeline (2026-10-29-ops-investor-funnel.sql) */
/* ------------------------------------------------------------------ */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FUNNEL_EVENTS = ['app_open', 'zoho_connect_started', 'zoho_callback', 'zoho_org_selected', 'zoho_sync', 'zoho_gstr2b_sync'];
const ZOHO_LOG_OPS = ['oauth_start', 'oauth_callback', 'select_org', 'sync_all', 'backfill_all', 'sync_gstr2b', 'sync_item_lines', 'import_export_lines'];

// Signup + last sign-in time only (GoTrue admin, service role). Never the email
// or phone: the funnel needs "have they logged in", not who they are.
async function loadAuthTimes(ids) {
  const out = {};
  await Promise.all(ids.filter((id) => UUID_RE.test(id)).map(async (id) => {
    try {
      const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${id}`, {
        headers: { apikey: process.env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` }
      });
      if (!r.ok) return;
      const u = await r.json();
      out[id] = { created_at: u.created_at || null, last_sign_in_at: u.last_sign_in_at || null };
    } catch (err) {
      console.error('loadAuthTimes failed:', err && err.message);
    }
  }));
  return out;
}

async function loadInvestorTenants() {
  // null (not []) when the table isn't there yet, so the UI can say "run the migration".
  return selectRows('ops_investor_tenants', 'select=ref,user_id,invited_at&order=invited_at.desc&limit=500').catch(() => null);
}

async function loadInvestorRows(userIds, { ref, allEvents } = {}) {
  const ids = userIds.filter((id) => UUID_RE.test(id));
  const inIds = `in.(${ids.join(',')})`;
  const evNames = allEvents ? '' : `&name=in.(${FUNNEL_EVENTS.join(',')})`;
  const [views, events, logs, users] = await Promise.all([
    selectRows('preview_views', `select=ref,event,country,created_at${ref ? '&ref=eq.' + encodeURIComponent(ref) : ''}&order=created_at.desc&limit=5000`).catch(() => []),
    ids.length ? selectRows('product_events', `select=user_id,name,props,at&user_id=${inIds}${evNames}&order=at.desc&limit=5000`).catch(() => []) : [],
    ids.length ? selectRows('connector_logs', `select=user_id,connector_type,operation,status,error_message,records_synced,created_at&user_id=${inIds}&connector_type=eq.zoho_books&operation=in.(${ZOHO_LOG_OPS.join(',')})&order=created_at.desc&limit=5000`).catch(() => []) : [],
    loadAuthTimes(ids)
  ]);
  return { views, events, logs, users };
}

async function buildInvestorTenantsView() {
  const tenants = await loadInvestorTenants();
  const list = tenants || [];
  const data = await loadInvestorRows(list.map((x) => x.user_id).filter(Boolean));
  return Object.assign(investorFunnel.buildInvestorTenants(Object.assign({ tenants: list }, data)), {
    tenants_table: tenants !== null,
    generated_at: new Date().toISOString()
  });
}

async function buildInvestorTimelineView(refRaw) {
  const ref = investorFunnel.cleanRef(refRaw);
  if (!ref) return null;
  const rows = await selectRows('ops_investor_tenants', `select=ref,user_id,invited_at&ref=eq.${encodeURIComponent(ref)}&limit=1`).catch(() => []);
  const tenant = rows[0] || { ref, user_id: null, invited_at: null };
  const data = await loadInvestorRows(tenant.user_id ? [tenant.user_id] : [], { ref, allEvents: true });
  return investorFunnel.buildInvestorTimeline(tenant, data);
}

/* ------------------------------------------------------------------ */
/* handler                                                             */
/* ------------------------------------------------------------------ */

module.exports = async (req, res) => {
  const action = (req.query && req.query.action) || '';

  // ---- track: partner-authed, fail-open ----
  if (action === 'track') {
    if (req.method !== 'POST') { notFound(res); return; }
    try {
      const user = await getUserFromRequest(req);
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return; }
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      await track(user.id, body.name, body.props, user.member ? user.auth_id : null);
      res.status(202).json({ ok: true });
    } catch (err) {
      // never surface tracking failure to the product
      res.status(202).json({ ok: true });
    }
    return;
  }

  // ---- team logins (api/_lib/team.js): the signed-in person's own JWT ----
  if (/^team-/.test(action || '')) {
    return team.handle(action, req, res, {
      getUserFromRequest, selectRows, insertRows, updateRows, restRequest,
      sendEmail: (msg) => cfoPack.sendViaResend(fetch, msg)
    });
  }

  // ---- waitlist: public marketing-site signup (reached via the
  // /api/waitlist rewrite in vercel.json; handler in _lib/waitlist.js) ----
  if (action === 'waitlist') return waitlist(req, res);

  // ---- preview-view: public, fail-open view log for /preview (_lib/previewView.js) ----
  if (action === 'preview-view') return previewView(req, res);

  // ---- CFO pack: daily cron (CRON_SECRET) and a user's own test send ----
  if (action === 'cron-reader-eval') {
    // Nightly: the test bank (api/_lib/readerBank.js) through the real AI reader. Result kept in reader_log (kind 'eval').
    const expected = process.env.CRON_SECRET;
    if (!expected) { res.status(500).json({ error: 'CRON_SECRET not configured' }); return; }
    const authValid = req.headers['authorization'] === `Bearer ${expected}` || (req.query && req.query.cron_secret === expected);
    if (!authValid) { res.status(401).json({ error: 'Unauthorized' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(await runReaderEval());
    return;
  }

  if (action === 'cron-cfo-pack') {
    const expected = process.env.CRON_SECRET;
    if (!expected) { res.status(500).json({ error: 'CRON_SECRET not configured' }); return; }
    const authValid = req.headers['authorization'] === `Bearer ${expected}` || (req.query && req.query.cron_secret === expected);
    if (!authValid) { res.status(401).json({ error: 'Unauthorized' }); return; }
    try {
      const out = await cfoPack.runCron({ selectRows, insertRows, fetch }, {
        userId: req.query.user_id || null, force: req.query.force === '1'
      });
      console.log('[cfo-pack] cron', JSON.stringify(out));
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(out);
    } catch (err) {
      console.error('[cfo-pack] cron failed:', err && err.message);
      res.status(500).json({ error: 'cfo pack cron failed' });
    }
    return;
  }
  if (action === 'cfo-pack-test') {
    if (req.method !== 'POST') { notFound(res); return; }
    try {
      const user = await getUserFromRequest(req);
      if (!user) { res.status(401).json({ error: 'Unauthorized' }); return; }
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const r = await cfoPack.sendTest({ selectRows, insertRows, fetch }, { user, period: body.period });
      res.status(r.status).json(r.body);
    } catch (err) {
      console.error('[cfo-pack] test failed:', err && err.message);
      res.status(500).json({ error: 'Could not send the test email.' });
    }
    return;
  }

  // ---- everything else: founder allowlist, 404 if not ----
  const gate = await isOpsAdmin(req);
  if (!gate.ok) { notFound(res); return; }

  try {
    if (action === 'partners' && req.method === 'GET') {
      const rows = await buildPartners();
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ partners: rows, generated_at: new Date().toISOString() });
      return;
    }

    if (action === 'people' && req.method === 'GET') {
      // Team logins, analysed (api/_lib/opsTeam.js). Not 'team-*': those route to the person's own team API above.
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(await opsTeam.load({ selectRows, loadUserEmails }));
      return;
    }

    if (action === 'member-note-draft' && req.method === 'GET') {
      if (!req.query.account_id || !req.query.stakeholder_id) { res.status(400).json({ error: 'account_id and stakeholder_id required' }); return; }
      const out = await require('./_lib/margynWatch').draftMemberNote(String(req.query.account_id), String(req.query.stakeholder_id));
      res.setHeader('Cache-Control', 'no-store');
      res.status(out.error ? 400 : 200).json(out);
      return;
    }

    if (action === 'member-note' && req.method === 'POST') {
      // A hand-written update to one team member's WhatsApp (margynWatch.sendMemberNote). dry_run shows it first.
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      if (!body.account_id || !body.stakeholder_id) { res.status(400).json({ error: 'account_id and stakeholder_id required' }); return; }
      const out = await require('./_lib/margynWatch').sendMemberNote(String(body.account_id), String(body.stakeholder_id),
        { params: body.params, dryRun: !!body.dry_run, resetComparison: !!body.reset_comparison });
      res.setHeader('Cache-Control', 'no-store');
      res.status(out.error ? 400 : 200).json(out);
      return;
    }

    if (action === 'reader-eval' && req.method === 'POST') {
      // "Run the test now" in the Ops Console: same as the nightly run.
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(await runReaderEval());
      return;
    }

    if (action === 'understanding' && req.method === 'GET') {
      // How Margyn understood WhatsApp messages (reader.js, 6 Dec 2026): counts and labels only, never a message.
      // Plus what people asked for that Margyn can't do yet (a generic line Margyn wrote, no names or amounts).
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(await buildUnderstanding());
      return;
    }

    if (action === 'watch-log' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(await buildWatchLog(req.query.day));
      return;
    }

    if (action === 'figures' && req.method === 'GET') {
      // Margyn's figures against each account's own books after its last sync (figureCheck.js).
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(await buildFigures());
      return;
    }

    if (action === 'metrics' && req.method === 'GET') {
      const out = await loadOpsMetrics();
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(out);
      return;
    }

    if (action === 'partner' && req.method === 'GET') {
      const userId = req.query.userId;
      if (!userId) { res.status(400).json({ error: 'userId required' }); return; }
      const detail = await buildPartnerDetail(userId);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(detail);
      return;
    }

    if (action === 'note' && req.method === 'PUT') {
      const userId = req.query.userId;
      if (!userId) { res.status(400).json({ error: 'userId required' }); return; }
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const note = String(body.note == null ? '' : body.note).slice(0, 4000);
      const saved = await insertRows(
        'ops_partner_notes',
        [{ user_id: userId, note, updated_at: new Date().toISOString(), updated_by: gate.by }],
        { onConflict: 'user_id', merge: true }
      );
      res.status(200).json({ ok: true, note: saved[0] || { user_id: userId, note } });
      return;
    }

    if (action === 'investor-tenants' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(await buildInvestorTenantsView());
      return;
    }

    if (action === 'investor-timeline' && req.method === 'GET') {
      const out = await buildInvestorTimelineView(req.query.ref);
      if (!out) { res.status(400).json({ error: 'ref required' }); return; }
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json(out);
      return;
    }

    if (action === 'investor-tenant' && req.method === 'PUT') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const ref = investorFunnel.cleanRef(body.ref);
      if (!ref || ref === 'direct') { res.status(400).json({ error: 'ref required (a-z 0-9 _ -)' }); return; }
      const userId = body.user_id ? String(body.user_id).trim() : null;
      if (userId && !UUID_RE.test(userId)) { res.status(400).json({ error: 'user_id must be a Margyn login id (uuid)' }); return; }
      const row = { ref, user_id: userId, updated_at: new Date().toISOString(), updated_by: gate.by };
      if (body.invited_at && !isNaN(Date.parse(body.invited_at))) row.invited_at = new Date(body.invited_at).toISOString();
      const saved = await insertRows('ops_investor_tenants', [row], { onConflict: 'ref', merge: true });
      res.status(200).json({ ok: true, tenant: saved[0] || row });
      return;
    }

    if (action === 'first-message' && req.method === 'POST') {
      // Margyn's first WhatsApp to one new owner, now, instead of at the next run. Same rules as the run's own
      // (margynWatch.helloOwner): once ever, to the number on the account, never in the middle of a Tally sync.
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const id = String(body.account_id || '');
      if (!/^[0-9a-f-]{36}$/i.test(id)) { res.status(400).json({ error: 'account_id required' }); return; }
      const out = await require('./_lib/margynWatch').helloOwner(id);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ sent: !!out.sent, reason: out.reason || null });
      return;
    }

    if (action === 'event-schema' && req.method === 'GET') {
      res.status(200).json({ events: EVENT_SCHEMA });
      return;
    }

    // ---- OUT OF SCOPE v0: support mode / impersonation / full data snapshot ----
    if (action === 'support-mode' || action === 'impersonate' || action === 'snapshot') {
      // TODO(v1): decide the consent + audit-log model before building this.
      // Deliberately not implemented. Returns 404 like any unknown action.
      notFound(res);
      return;
    }

    notFound(res);
  } catch (err) {
    console.error('api/ops error:', err && err.message);
    res.status(500).json({ error: 'ops query failed' });
  }
};
