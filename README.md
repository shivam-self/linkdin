# LinkedIn Hiring Extractor

A Chrome extension that scrapes hiring posts from LinkedIn's feed, extracts structured data, and manages leads in a built-in CRM dashboard with optional bulk email capabilities.

## Features

- **One-click extraction** — Scrape hiring posts from the current LinkedIn page
- **Structured data** — Extracts company, role, emails, phones, salary, location, experience, tags
- **CRM Dashboard** — Search, filter, sort, paginate, merge duplicates, add notes
- **Export** — Download leads as CSV or Excel
- **Webhook** — Send selected leads to n8n or other webhooks
- **Bulk email** — Send emails to extracted recipients via your own SMTP/email server

## Getting Started

### 1. Load the Extension

1. Open Chrome and go to `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select the `linkedin-extractor` folder
4. The extension icon will appear in your toolbar

### 2. Extract Leads

1. Navigate to any LinkedIn feed page showing hiring posts
2. Click the extension icon and select **Extract Current Page**
3. The CRM dashboard opens with extracted data

### 3. Email Server Setup (Optional)

Run the local email server to send bulk emails:

```bash
cd mailer
npm install
```

Create a `.env` file in the project root:

```env
EMAIL_USER=your-gmail@gmail.com
EMAIL_PASS=your-google-app-password
```

Start the server:

```bash
npm start
```

The server runs on `http://localhost:3456` by default.

### 4. Vercel Deployment (Optional)

Deploy the API as a serverless function:

```bash
# Add EMAIL_USER and EMAIL_PASS as environment variables in Vercel dashboard
vercel --prod
```

Set the email server URL in the CRM dashboard settings to your Vercel URL.

## Project Structure

```
├── api/send-emails.js        # Vercel serverless email function
├── linkedin-extractor/        # Chrome Extension
│   ├── manifest.json
│   ├── core/                  # Data processing pipeline
│   ├── popup/                 # Extension popup UI
│   ├── dashboard/             # CRM dashboard
│   └── utils/                 # Utilities
├── mailer/                    # Local Express email server
└── .env                       # Credentials (gitignored)
```

## Privacy

- All data stays in your browser's local storage
- No data is sent to third parties
- The `.env` file with credentials is gitignored
- Email recipient data is not tracked in git
# cromer-extention

## Scheduled email queue

Dashboard sends are persisted in extension local storage and delivered Monday–Friday, 09:00 inclusive to 18:00 exclusive in Asia/Kolkata. Night and weekend submissions wait for the next weekday at 09:00. Reload the extension after updating to grant the alarms permission, and restart/redeploy the mail API to enable its delivery guard.

The Manifest V3 background worker uses one scheduled alarm and one recipient per wake-up (minimum 30 seconds between attempts). There is no idle polling, and the dashboard need not stay open. Arc must be running; after reopening, pending work resumes in the next permitted window. Sleeping/offline computers can delay delivery. The local SMTP server must also be running, or configure the deployed API URL. No cloud cron or paid queue service is required.

Pause/resume and stop controls persist across dashboard reloads. Sent history updates only after explicit server confirmation. Failed or interrupted requests are not automatically retried because SMTP may already have delivered them; check Sent mail before manually retrying. Stopping does not recall a message already in flight. The backend and CLI also enforce the same hours; direct API/CLI calls outside them are rejected rather than queued. Submit through the dashboard for deferred delivery. Existing server recipient deduplication still applies.

The worker reads only queue, settings and sent history; it does not load the scraper or Excel library. Queue credentials are read from existing settings at send time. Browser storage quotas still apply to very large queues/history.

Run scheduler regression checks with `npm test`. Browser scheduling follows the [Chrome alarms API](https://developer.chrome.com/docs/extensions/reference/api/alarms). Actual browser/SMTP delivery should be checked after reloading; automated checks use a mocked browser and never send real mail.

A lightweight recovery alarm checks for a missing delivery alarm every 3 hours while the browser is running. It restores pending queue scheduling without changing the delivery window or per-email delay.
