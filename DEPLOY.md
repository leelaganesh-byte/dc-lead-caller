# DC Lead Caller — Deploy Guide

Instant outbound AI call to every new lead from digitalcatalyst.in.  
Stack: **Node.js + Express → GoHighLevel webhook → Sarvam AI voice agent**

---

## How it works

```
Lead fills form on digitalcatalyst.in
        ↓
GHL creates contact → fires webhook → POST /api/ghl/lead-webhook
        ↓
Server validates: Indian number? calling hours? duplicate?
        ↓
Sarvam AI places outbound call in <30 seconds
        ↓
Call completes → Sarvam fires POST /api/sarvam/webhook
        ↓
GHL contact gets a note with outcome + summary
```

---

## Step 1 — Credentials

| Variable | Where |
|---|---|
| `GHL_API_KEY` | GHL → Settings → Private Integrations → create key with scopes: `contacts.readonly`, `contacts.write`, `notes.write` |
| `GHL_LOCATION_ID` | GHL → Settings → Business Profile → Location ID |
| `SARVAM_API_KEY` | indus.sarvam.ai → API Keys |
| `SARVAM_ORG_ID` | From URL: `apps.sarvam.ai/orgs/**{ORG_ID}**/workspaces/...` |
| `SARVAM_WORKSPACE_ID` | From URL: `.../workspaces/**{WORKSPACE_ID}**/...` |
| `SARVAM_APP_ID` | indus.sarvam.ai → Deploy → copy App ID |
| `SARVAM_CONNECTION_ID` | indus.sarvam.ai → Deploy → Telephony → copy Connection ID |

---

## Step 2 — Sarvam voice agent

Create an agent at [indus.sarvam.ai](https://indus.sarvam.ai) with this system prompt:

```
You are an AI assistant for Digital Catalyst, a digital marketing agency in India.
You call leads who just submitted a form on digitalcatalyst.in.

Lead details:
- Name: {{lead_name}}
- Services they enquired about: {{services_offered}}
- Source: {{source}}

Your goals:
1. Confirm their interest and understand their business challenge
2. Explain how Digital Catalyst can help (SEO, Google Ads, Social Media, Website Design)
3. Book a free 20-minute consultation call

Opening line:
"Hello {{lead_name}}, this is an AI assistant calling from Digital Catalyst about the form
you just filled on our website. We help businesses with digital marketing. Is this a good
time to talk for two minutes?"

Language: Speak Hindi by default. Switch to English if the lead speaks English.
Tone: Warm, helpful, never pushy.

If they want a human: "Of course! I'll have one of our consultants call you back shortly."
If not interested: thank them politely and end the call.

Output variables to capture:
- interest_level: high / medium / low / not_interested
- meeting_requested: yes / no
- meeting_datetime: preferred slot if mentioned
- primary_objection: main concern if any
- call_summary: 2-sentence summary
- next_action: meeting_booked / callback / not_interested / no_answer
```

Add variables: `lead_name`, `lead_phone`, `lead_email`, `services_offered`, `crm_contact_id`, `source`  
Voice: **Bulbul V4** (Hindi). Enable per-language voices for English too.  
Deploy the agent → copy **App ID** and **Connection ID** into `.env`.

---

## Step 3 — Deploy

### Option A — Render (easiest)

1. Push this repo to GitHub
2. Render → New Web Service → connect repo
3. Set all env vars from `.env.example` in Render's dashboard
4. Set `PUBLIC_URL` to your Render URL (e.g. `https://dc-lead-caller.onrender.com`)
5. Keep `DRY_RUN=true` until tested

### Option B — Docker

```bash
cp .env.example .env
# Fill in your credentials
nano .env

docker-compose up -d
docker-compose logs -f
```

---

## Step 4 — GHL webhook

1. GHL → Settings → Notifications → Webhooks → **Add Webhook**
2. URL: `https://YOUR_DOMAIN/api/ghl/lead-webhook`
3. Event: **Contact Created**
4. Save

---

## Step 5 — Test

```bash
# Health check
curl https://YOUR_DOMAIN/api/status

# Manual call test (dry-run safe)
curl -X POST https://YOUR_DOMAIN/api/trigger-call \
  -H 'Content-Type: application/json' \
  -d '{"phone":"9876543210","name":"Test Lead","email":"test@example.com"}'

# View call log
curl https://YOUR_DOMAIN/api/call-log
```

Then submit the form on digitalcatalyst.in with your own mobile number. Watch logs:
```
📞 New lead: Test Lead +919876543210 — triggering call
[DRY RUN] Would call +919876543210 — set DRY_RUN=false to go live
```

---

## Step 6 — Go live

1. Confirm with Sarvam that your caller ID is registered for AI outbound calls (TRAI requirement)
2. Set `DRY_RUN=false` in env vars
3. Redeploy / restart
4. Submit the form — your phone rings within 30 seconds

---

## Rules built in

| Rule | Detail |
|---|---|
| Calling hours | 9 am – 9 pm IST only |
| Number validation | Indian mobiles only (+91 10-digit) |
| Deduplication | Same number not called twice within 10 minutes |
| Auto-retry | Up to 2 retries — 5 min then 30 min — on no-answer or busy |
| GHL note | Added on call initiation and on completion with outcome |

---

## Endpoints

| Endpoint | Purpose |
|---|---|
| `POST /api/ghl/lead-webhook` | GHL fires this on Contact Created |
| `POST /api/sarvam/webhook` | Sarvam fires this on call completion |
| `POST /api/trigger-call` | Manually trigger a test call |
| `GET /api/call-log` | View all call records |
| `GET /api/status` | Health check |
