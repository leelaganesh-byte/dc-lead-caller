require('dotenv').config();
const express = require('express');
const https   = require('https');
const cors    = require('cors');

const app = express();
app.use(express.json());
app.use(cors({ origin: '*' }));

const DRY_RUN = (process.env.DRY_RUN || 'true').toLowerCase() === 'true';
const LOC_ID  = process.env.GHL_LOCATION_ID || '';

/* ─── Helpers ─────────────────────────────────── */

function normalizeIndianPhone(raw) {
  if (!raw) return null;
  const d = String(raw).replace(/[^0-9]/g, '');
  if (d.length === 10) return '+91' + d;
  if (d.length === 11 && d.startsWith('0')) return '+91' + d.slice(1);
  if (d.length === 12 && d.startsWith('91')) return '+' + d;
  if (d.length === 13 && d.startsWith('91')) return '+' + d;
  return null;
}

function isCallingHour() {
  const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const h = ist.getHours();
  return h >= 9 && h < 21; // 9 am – 9 pm IST
}

function getSarvamBase() {
  const org = process.env.SARVAM_ORG_ID;
  const ws  = process.env.SARVAM_WORKSPACE_ID;
  if (!org || !ws || org.startsWith('your-') || ws.startsWith('your-')) return null;
  return `https://apps.sarvam.ai/api/scheduling/v1/orgs/${org}/workspaces/${ws}`;
}

function httpsReq(method, url, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const data   = body ? JSON.stringify(body) : null;
    const opts   = {
      hostname: parsed.hostname,
      path:     parsed.pathname + parsed.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        'Accept':       'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...extraHeaders,
      },
    };
    const req = https.request(opts, res => {
      let raw = '';
      res.on('data', c => (raw += c));
      res.on('end', () => {
        try {
          const json = JSON.parse(raw);
          if (res.statusCode >= 400) reject({ status: res.statusCode, data: json });
          else resolve(json);
        } catch (e) { reject({ status: res.statusCode, raw }); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function ghl(method, endpoint, body) {
  return httpsReq(
    method,
    `https://services.leadconnectorhq.com${endpoint}`,
    body,
    { Authorization: `Bearer ${process.env.GHL_API_KEY}`, Version: '2021-07-28' }
  );
}

function sarvam(method, path, body) {
  const base = getSarvamBase();
  if (!base) throw new Error('Sarvam not configured');
  return httpsReq(
    method,
    base + path,
    body,
    { 'X-API-Key': process.env.SARVAM_API_KEY }
  );
}

/* ─── Deduplication ───────────────────────────── */
const _recentCalls  = new Map();
const DEDUP_WINDOW  = 10 * 60 * 1000; // 10 minutes

/* ─── Call log (in-memory) ────────────────────── */
const callLog = [];

/* ═══════════════════════════════════════════════
   CORE: trigger an instant outbound Sarvam call
═══════════════════════════════════════════════ */
async function triggerCall({ phone, name, email, contactId }) {
  if (DRY_RUN) {
    const entry = { id: `dry-${Date.now()}`, type: 'dry-run', leadName: name, leadPhone: phone, launchedAt: new Date().toISOString(), status: 'dry-run' };
    callLog.unshift(entry);
    console.log(`[DRY RUN] Would call ${phone} (${name}) — set DRY_RUN=false to go live`);
    return entry;
  }

  const appId  = process.env.SARVAM_APP_ID;
  const connId = process.env.SARVAM_CONNECTION_ID;
  if (!getSarvamBase() || !appId || appId.startsWith('your-') || !connId || connId.startsWith('your-')) {
    throw new Error('SARVAM_APP_ID or SARVAM_CONNECTION_ID not set in .env');
  }

  const now    = new Date();
  const end    = new Date(now.getTime() + 60 * 60 * 1000);
  const whUrl  = `${(process.env.PUBLIC_URL || '').replace(/\/$/, '')}/api/sarvam/webhook`;

  const campaign = await sarvam('POST', '/campaigns', {
    name:        `LeadCall·${name.slice(0, 25)}·${now.toISOString().slice(0, 16)}`,
    description: 'Instant outbound call — new lead from digitalcatalyst.in',
    app_config: {
      app_id:              appId,
      app_type:            'agent',
      attempts_per_second: 1,
      connection_configs:  [{ connection_id: connId }],
      retry_config: {
        max_retries:            2,
        retry_interval_minutes: [5, 30],
        retry_on: { no_answer: { enabled: true }, busy: { enabled: true } },
      },
      webhook_config: { url: whUrl },
    },
    start_timestamp:  now.toISOString(),
    end_timestamp:    end.toISOString(),
    allowed_schedule: {
      allowed_start_time: '09:00',
      allowed_end_time:   '21:00',
      allowed_days:       ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'],
      timezone:           'Asia/Kolkata',
    },
  });

  const cohort = await sarvam('POST', `/campaigns/${campaign.campaign_id}/cohorts/stream`, {
    name:  `lead-${Date.now()}`,
    users: [{
      user_phone_number: phone,
      user_identifier:   contactId || `lead-${Date.now()}`,
      app_variables: {
        lead_name:        name,
        lead_phone:       phone,
        lead_email:       email,
        agency_name:      'Digital Catalyst',
        source:           'Website Form',
        services_offered: 'SEO, Google Ads, Social Media Marketing, Website Design, Performance Marketing',
        language:         'Hindi',
        crm_contact_id:   contactId || '',
      },
      app_overrides: { initial_language_name: 'Hindi' },
    }],
  });

  const entry = {
    id:              `call-${Date.now()}`,
    type:            'instant-lead',
    sarvamCampaignId: campaign.campaign_id,
    sarvamCohortId:   cohort.cohort_id,
    leadName:        name,
    leadPhone:       phone,
    leadEmail:       email,
    contactId,
    launchedAt:      now.toISOString(),
    status:          'dialing',
    result:          null,
  };
  callLog.unshift(entry);

  if (contactId && LOC_ID && process.env.GHL_API_KEY) {
    ghl('POST', `/contacts/${contactId}/notes`, {
      body: `[Instant Call Initiated] Digital Catalyst AI called this lead at ${now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}\nSarvam Campaign: ${campaign.campaign_id}`,
      userId: ''
    }).catch(e => console.warn('[GHL note]', e?.data || e.message));
  }

  console.log(`✅ Sarvam call triggered: campaign=${campaign.campaign_id}`);
  return entry;
}

/* ═══════════════════════════════════════════════
   ROUTES
═══════════════════════════════════════════════ */

/* Health check */
app.get('/api/status', (req, res) => {
  res.json({
    ok:      true,
    dryRun:  DRY_RUN,
    sarvam:  !!getSarvamBase(),
    ghl:     !!(LOC_ID && process.env.GHL_API_KEY),
    calls:   callLog.length,
  });
});

/* GHL webhook — Contact Created / Form Submitted
   Set this URL in GHL: Settings → Webhooks → Contact Created */
app.post('/api/ghl/lead-webhook', (req, res) => {
  res.json({ ok: true }); // respond immediately so GHL won't retry

  const ev = req.body || {};
  const locId = ev.locationId || ev.location_id || '';
  if (locId && LOC_ID && locId !== LOC_ID) return; // ignore other locations

  const rawPhone  = ev.phone || ev.Phone || ev.contact?.phone || '';
  const name      = (
    ev.contact_name || ev.name || ev.Name || ev.full_name ||
    ev.contact?.name ||
    `${ev.firstName || ev.first_name || ''} ${ev.lastName || ev.last_name || ''}`.trim() ||
    'there'
  ).trim();
  const email     = ev.email || ev.Email || ev.contact?.email || '';
  const contactId = ev.contactId || ev.contact_id || ev.id || ev.contact?.id || '';

  if (!rawPhone) return console.log('[lead-webhook] no phone, skip');

  const phone = normalizeIndianPhone(rawPhone);
  if (!phone) return console.log(`[lead-webhook] non-Indian number "${rawPhone}", skip`);

  // Dedup
  const last = _recentCalls.get(phone);
  if (last && Date.now() - last < DEDUP_WINDOW) {
    return console.log(`[lead-webhook] dup suppressed for ${phone}`);
  }
  _recentCalls.set(phone, Date.now());

  if (!isCallingHour()) {
    console.log(`[lead-webhook] outside calling hours for ${phone}`);
    if (contactId && LOC_ID && process.env.GHL_API_KEY) {
      ghl('POST', `/contacts/${contactId}/notes`, {
        body: `[Instant Call Skipped] Lead submitted outside calling hours (9 am–9 pm IST).`,
        userId: ''
      }).catch(() => {});
    }
    return;
  }

  console.log(`📞 New lead: ${name} ${phone} — triggering call`);
  triggerCall({ phone, name, email, contactId }).catch(err =>
    console.error('[triggerCall]', err?.data || err.message || err)
  );
});

/* Sarvam webhook — call completion */
const _seen = new Set();
app.post('/api/sarvam/webhook', (req, res) => {
  res.json({ ok: true });
  const ev = req.body || {};
  if (ev.attempt_id && _seen.has(ev.attempt_id)) return;
  if (ev.attempt_id) _seen.add(ev.attempt_id);

  const out = ev.output_agent_variables || {};
  console.log(`[sarvam-webhook] campaign=${ev.campaign_id} status=${ev.connectivity_status} phone=${ev.user_phone_number}`);

  // Update call log entry
  const entry = callLog.find(l => l.sarvamCampaignId === ev.campaign_id);
  if (entry) {
    entry.status          = ev.connectivity_status || 'completed';
    entry.duration        = ev.duration;
    entry.interestLevel   = out.interest_level    || '';
    entry.meetingRequested = out.meeting_requested || '';
    entry.meetingDatetime  = out.meeting_datetime  || '';
    entry.callSummary      = out.call_summary      || '';
    entry.nextAction       = out.next_action       || '';
    entry.result           = ev.completion_status  || '';
  }

  // Push note to GHL
  const contactId = ev.user_identifier && !ev.user_identifier.startsWith('lead-')
    ? ev.user_identifier
    : (ev.initial_agent_variables?.crm_contact_id || '');

  if (contactId && LOC_ID && process.env.GHL_API_KEY) {
    const note = [
      `[Sarvam Call Result · Digital Catalyst] ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`,
      `Status: ${ev.connectivity_status || 'unknown'} | Duration: ${ev.duration ? Math.round(ev.duration) + 's' : 'N/A'}`,
      out.interest_level     ? `Interest: ${out.interest_level}`              : null,
      out.meeting_requested === 'yes' ? `✅ Meeting: ${out.meeting_datetime || 'TBD'}` : null,
      out.primary_objection  ? `Objection: ${out.primary_objection}`          : null,
      out.next_action        ? `Next: ${out.next_action}`                     : null,
      out.call_summary       ? `\nSummary: ${out.call_summary}`               : null,
    ].filter(Boolean).join('\n');
    ghl('POST', `/contacts/${contactId}/notes`, { body: note, userId: '' }).catch(() => {});
  }
});

/* Manual trigger — for testing */
app.post('/api/trigger-call', async (req, res) => {
  try {
    const { phone, name, email, contactId } = req.body;
    if (!phone) return res.status(400).json({ ok: false, error: 'phone required' });
    const normalized = normalizeIndianPhone(phone);
    if (!normalized) return res.status(400).json({ ok: false, error: 'Must be an Indian mobile number (10 digits)' });
    const entry = await triggerCall({ phone: normalized, name: name || 'Lead', email: email || '', contactId: contactId || '' });
    res.json({ ok: true, entry, dryRun: DRY_RUN });
  } catch (err) {
    console.error('[/api/trigger-call]', err);
    res.status(500).json({ ok: false, error: err?.data?.error?.message || err.message || String(err) });
  }
});

/* Call log */
app.get('/api/call-log', (req, res) => res.json({ ok: true, dryRun: DRY_RUN, calls: callLog }));

const PORT = parseInt(process.env.PORT) || 3010;
app.listen(PORT, () => {
  console.log(`\n✅  DC Lead Caller running at http://localhost:${PORT}`);
  console.log(`📞  DRY_RUN = ${DRY_RUN}  (set DRY_RUN=false in .env to go live)`);
  console.log(`🔗  GHL Location: ${LOC_ID || '(not set)'}`);
  console.log(`🤖  Sarvam:       ${getSarvamBase() ? 'configured' : '(not configured)'}\n`);
});
