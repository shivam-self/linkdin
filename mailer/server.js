import { assertSendWindow } from '../linkedin-extractor/core/send-schedule.js';
import dotenv from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), '..', '.env') });

import express from 'express';
import cors from 'cors';
import nodemailer from 'nodemailer';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';

const RECIPIENTS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'recipients.json');
const RESULTS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'results.json');
const SENT_EMAILS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'sent_emails.json');

// ─── In-Memory Log Store ───────────────────────────────────────────────────
const LOG_STORE = [];
const MAX_LOGS = 200;

function log(level, msg, data = null) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(data ? { data } : {}),
  };
  LOG_STORE.push(entry);
  if (LOG_STORE.length > MAX_LOGS) LOG_STORE.shift();
  const prefix = { INFO: '🔵', OK: '✅', WARN: '⚠️', ERROR: '❌' }[level] || '•';
  console.log(`${prefix} [${entry.ts}] ${msg}`, data ? JSON.stringify(data) : '');
}

// ─── Label Rules ──────────────────────────────────────────────────────────
const LABEL_RULES = [
  { pattern: /unpaid/i, label: '[Unpaid Intern]' },
  { pattern: /paid/i, label: '[Paid Intern]' },
  { pattern: /onsite|on.?site/i, label: '[On-site]' },
  { pattern: /remote/i, label: '[Remote]' },
  { pattern: /hybrid/i, label: '[Hybrid]' },
  { pattern: /full.?time|fulltime/i, label: '[Full-time]' },
];

function matchLabel(category) {
  for (const rule of LABEL_RULES) {
    if (rule.pattern.test(category)) return rule.label;
  }
  return `[${category}]`;
}

function buildSubjectLabel(categories) {
  if (!categories?.length) return '';
  const labels = [...new Set(categories.map(matchLabel))];
  return labels.join(' ') + ' ';
}

function readRecipients() {
  if (!existsSync(RECIPIENTS_FILE)) return [];
  return JSON.parse(readFileSync(RECIPIENTS_FILE, 'utf-8'));
}

function writeRecipients(data) {
  writeFileSync(RECIPIENTS_FILE, JSON.stringify(data, null, 2));
}

function readResults() {
  if (!existsSync(RESULTS_FILE)) return [];
  return JSON.parse(readFileSync(RESULTS_FILE, 'utf-8'));
}

function writeResults(data) {
  writeFileSync(RESULTS_FILE, JSON.stringify(data, null, 2));
}

function readSentEmails() {
  if (!existsSync(SENT_EMAILS_FILE)) return {};
  return JSON.parse(readFileSync(SENT_EMAILS_FILE, 'utf-8'));
}

function writeSentEmails(data) {
  writeFileSync(SENT_EMAILS_FILE, JSON.stringify(data, null, 2));
}

const sentEmailsMap = readSentEmails();

// ─── Express Setup ────────────────────────────────────────────────────────
const app = express();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.options('*', cors());
app.use(express.json());

// ─── Env Check ────────────────────────────────────────────────────────────
if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
  log('ERROR', 'Missing EMAIL_USER or EMAIL_PASS env vars — server will crash');
  process.exit(1);
}

log('INFO', 'Starting email server', {
  EMAIL_USER: process.env.EMAIL_USER,
  credentialsConfigured: Boolean(process.env.EMAIL_PASS),
});

// ─── Nodemailer Transporter ───────────────────────────────────────────────
const transporter = nodemailer.createTransport({
  service: 'gmail',
  pool: true,
  maxConnections: 1,
  rateDelta: 2000,
  rateLimit: 5,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

// Verify on startup
transporter.verify((err, success) => {
  if (err) {
    log('ERROR', 'Gmail SMTP verification FAILED', { error: err.message, code: err.code });
  } else {
    log('OK', 'Gmail SMTP verified — transporter is ready', { success });
  }
});

// ─── Unified Send Function ────────────────────────────────────────────────────
async function sendEmail({ to, subject, text, from, user, pass }) {
  const authUser = user || process.env.EMAIL_USER;
  const authPass = pass || process.env.EMAIL_PASS;
  
  if (!authUser || !authPass) {
    throw new Error('Email credentials not provided and no default configured.');
  }

  const localTransporter = nodemailer.createTransport({
    service: 'gmail',
    pool: true,
    maxConnections: 1,
    auth: {
      user: authUser,
      pass: authPass,
    },
  });

  const fromAddr = from || authUser;
  try {
    assertSendWindow();
    const info = await localTransporter.sendMail({ from: fromAddr, to, subject, text });
    return { messageId: info.messageId, response: info.response };
  } finally { localTransporter.close(); }
}

// ─── Routes ───────────────────────────────────────────────────────────────

// Health check
app.get(['/', '/health'], (req, res) => {
  log('INFO', 'Health check requested');
  res.json({
    status: 'running',
    port: process.env.PORT || 3457,
    emailUser: process.env.EMAIL_USER,
    logCount: LOG_STORE.length,
    recipientsFile: RECIPIENTS_FILE,
    resultsFile: RESULTS_FILE,
  });
});

// ─── NEW: View logs endpoint ───────────────────────────────────────────────
app.get('/logs', (req, res) => {
  const last = parseInt(req.query.last) || 50;
  res.json({
    total: LOG_STORE.length,
    logs: LOG_STORE.slice(-last),
  });
});

// ─── NEW: Synchronous test-email endpoint (shows real error) ──────────────
app.post('/test-email', async (req, res) => {
  const { to } = req.body;
  if (!to) return res.status(400).json({ error: 'Provide { to: "email@example.com" }' });

  log('INFO', `[TEST] Sending test email to ${to} via Gmail SMTP`);
  try {
    const info = await sendEmail({
      to,
      subject: '✅ Test Email from Local Server',
      text: `Hello!\n\nYeh test email Local server se successfully bheja gaya via Gmail SMTP.\n\n- Shivam Gupta\n9305302337`,
    });
    log('OK', `[TEST] Email sent successfully to ${to}`, info);
    return res.json({ success: true, to, mode: 'smtp', ...info });
  } catch (err) {
    log('ERROR', `[TEST] Email send FAILED to ${to}`, { error: err.message, code: err.code });
    return res.status(500).json({
      success: false,
      error: err.message,
      code: err.code,
      mode: 'smtp',
      hint: 'Check EMAIL_USER / EMAIL_PASS. Make sure you are using an App Password.',
    });
  }
});

// ─── Recipients ───────────────────────────────────────────────────────────
app.get('/recipients', (req, res) => {
  let list = readRecipients();
  const { category } = req.query;
  if (category) {
    const re = new RegExp(category, 'i');
    list = list.filter(r => r.categories.some(c => re.test(c)));
  }
  res.json({ total: list.length, recipients: list });
});

app.post('/recipients', (req, res) => {
  const { recipients } = req.body;
  if (!recipients?.length) {
    return res.status(400).json({ error: 'Missing recipients array' });
  }

  let list = readRecipients();
  let added = 0, merged = 0;
  for (const item of recipients) {
    if (!item.email) continue;
    const emailKey = item.email.toLowerCase();
    const existing = list.find(r => r.email.toLowerCase() === emailKey);
    if (existing) {
      if (item.name && !existing.name) existing.name = item.name;
      const cats = item.categories || [];
      for (const c of cats) {
        if (!existing.categories.includes(c)) existing.categories.push(c);
      }
      merged++;
    } else {
      list.push({ email: item.email, name: item.name || '', categories: item.categories || [], addedAt: new Date().toISOString() });
      added++;
    }
  }

  writeRecipients(list);
  log('INFO', `Recipients updated: +${added} new, ${merged} merged. Total: ${list.length}`);
  res.json({ added, merged, total: list.length });
});

app.delete('/recipients', (req, res) => {
  const { email, category } = req.query;
  let list = readRecipients();
  if (email) {
    list = list.filter(r => r.email !== email);
  } else if (category) {
    const re = new RegExp(category, 'i');
    list = list.filter(r => !r.categories.some(c => re.test(c)));
  } else {
    return res.status(400).json({ error: 'Provide ?email= or ?category=' });
  }
  writeRecipients(list);
  res.json({ total: list.length });
});

app.get('/stats', (req, res) => {
  const list = readRecipients();
  const categoryCount = {};
  for (const r of list) {
    for (const c of r.categories) {
      categoryCount[c] = (categoryCount[c] || 0) + 1;
    }
  }
  res.json({ total: list.length, byCategory: categoryCount });
});

// ─── Send Emails ──────────────────────────────────────────────────────────
app.post(['/send-emails', '/api/send-emails'], async (req, res) => {
  try { assertSendWindow(); } catch (error) {
    return res.status(409).json({ error: error.message, code: error.code, nextAttemptAt: error.nextAttemptAt });
  }
  const { emails, categories, subject, body, emailUser, emailPass } = req.body;

  if (!subject || !body) {
    return res.status(400).json({ error: 'Missing required fields: subject, body' });
  }

  let targetEmails = emails;
  let matchedCategories = categories;

  if (!targetEmails && categories?.length) {
    const list = readRecipients();
    const reList = categories.map(c => ({ raw: c, re: new RegExp(c, 'i') }));
    const matched = [];
    for (const r of list) {
      for (const cr of reList) {
        if (r.categories.some(c => cr.re.test(c))) { matched.push(r.email); break; }
      }
    }
    targetEmails = [...new Set(matched)];
  }

  const originalCount = targetEmails?.length || 0;
  if (targetEmails?.length) {
    targetEmails = targetEmails.filter(e => !sentEmailsMap[e]);
  }

  if (!targetEmails?.length) {
    log('WARN', 'send-emails called with 0 recipients or all already sent');
    return res.status(400).json({ error: 'No recipients found or all requested emails have already been sent.' });
  }
  
  if (originalCount > targetEmails.length) {
    log('INFO', `Skipped ${originalCount - targetEmails.length} emails that were already sent`);
  }

  const labelPrefix = buildSubjectLabel(matchedCategories);
  const finalSubject = labelPrefix + subject;
  const total = targetEmails.length;

  // If client requested sync send (Queue mode) or single email
  if (req.body.sync || total === 1) {
    const email = targetEmails[0];
    log('INFO', `[Queue Sync] Sending to: ${email}`);
    try {
      const info = await sendEmail({ to: email, subject: finalSubject, text: body, user: emailUser, pass: emailPass });
      log('OK', `Sent to ${email}`, { messageId: info.messageId });
      sentEmailsMap[email] = new Date().toISOString();
      writeSentEmails(sentEmailsMap);
      return res.json({
        status: 'sent',
        sent: 1,
        failed: 0,
        results: [{ email, status: 'sent', messageId: info.messageId }]
      });
    } catch (err) {
      log('ERROR', `Failed to send to ${email}`, { error: err.message, code: err.code });
      return res.status(500).json({
        status: 'failed',
        sent: 0,
        failed: 1,
        error: err.message,
        code: err.code,
        results: [{ email, status: 'failed', error: err.message }]
      });
    }
  }

  log('INFO', `Queuing ${total} emails`, { subject: finalSubject, recipients: targetEmails });

  // Respond immediately — don't timeout extension
  res.status(202).json({
    status: 'queued',
    sent: total,
    failed: 0,
    message: `${total} email(s) queued for delivery`,
    results: targetEmails.map(e => ({ email: e, status: 'queued' })),
  });

  // Background send
  (async () => {
    const results = [];
    for (const email of targetEmails) {
      try {
        log('INFO', `Sending to: ${email}`);
        const info = await sendEmail({ to: email, subject: finalSubject, text: body, user: emailUser, pass: emailPass });
        log('OK', `Sent to ${email}`, { messageId: info.messageId });
        results.push({ email, status: 'sent', messageId: info.messageId });
        
        sentEmailsMap[email] = new Date().toISOString();
        writeSentEmails(sentEmailsMap);
      } catch (err) {
        log('ERROR', `Failed to send to ${email}`, { error: err.message, code: err.code });
        results.push({ email, status: 'failed', error: err.message });
      }
    }

    const sent = results.filter(r => r.status === 'sent').length;
    const failed = results.filter(r => r.status === 'failed').length;
    log('OK', `Batch complete: ${sent} sent, ${failed} failed`);

    const history = readResults();
    history.push({
      timestamp: new Date().toISOString(),
      categories: matchedCategories || null,
      emails: targetEmails,
      subject: finalSubject,
      sent,
      failed,
      results,
    });
    writeResults(history);
  })();
});

app.get('/results', (req, res) => {
  const history = readResults();
  res.json({ total: history.length, results: history });
});

// ─── Start ────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3457;
app.listen(PORT, () => {
  log('OK', `Server started on port ${PORT}`);
});
