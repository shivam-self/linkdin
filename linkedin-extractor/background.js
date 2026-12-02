import { nextSendTime } from './core/send-schedule.js';
const KEY = 'emailQueue';
const ALARM = 'email-delivery';
const RECOVERY_ALARM = 'email-queue-recovery';
const RECOVERY_MINUTES = 3 * 60;
let chain = Promise.resolve();
const serial = fn => { const result = chain.then(fn); chain = result.catch(console.error); return result; };
const load = async () => (await chrome.storage.local.get(KEY))[KEY];
const save = q => chrome.storage.local.set({ [KEY]: q });
async function schedule(q) {
    await chrome.alarms.clear(ALARM);
    if (!q || q.paused || q.index >= q.emails.length) return;
    q.nextAttemptAt = nextSendTime(Math.max(Date.now(), q.nextAttemptAt || 0));
    await save(q);
    await chrome.alarms.create(ALARM, { when: Math.max(Date.now() + 1000, q.nextAttemptAt) });
}
async function tick() {
    const q = await load();
    if (!q || q.paused || q.index >= q.emails.length) return;
    // A terminated request may have reached SMTP. Never silently send it twice.
    if (q.inFlight) {
        q.error = 'Previous delivery outcome unknown. Check Sent mail before starting another queue.';
        q.failed++; q.index++; q.inFlight = false;
        await save(q);
    }
    if (q.index >= q.emails.length) return schedule(q);
    if (nextSendTime() > Date.now() || q.nextAttemptAt > Date.now()) return schedule(q);
    const email = q.emails[q.index];
    q.inFlight = true;
    await save(q);
    // Recover after unexpected worker termination without a continuously running timer.
    await chrome.alarms.create(ALARM, { when: Date.now() + 60000 });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25000);
    try {
        const { settings = {}, sentEmails = [] } = await chrome.storage.local.get(['settings', 'sentEmails']);
        const count = sentEmails.filter(x => (typeof x === 'string' ? x : x.email)?.toLowerCase() === email.toLowerCase()).length;
        if (count >= 3) throw new Error('Recipient already reached 3 sends.');
        // Credentials are read only when sending, never copied into queue records.
        const response = await fetch(q.endpoint, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
            body: JSON.stringify({ emails: [email], subject: q.subject, body: q.body, sync: true,
                emailUser: settings.emailUser || '', emailPass: settings.emailPass || '' })
        });
        const result = await response.json();
        if (result.code === 'OUTSIDE_SEND_WINDOW') {
            q.nextAttemptAt = result.nextAttemptAt; q.inFlight = false;
            await save(q); return schedule(q);
        }
        if (!response.ok || result.sent !== 1 || result.results?.[0]?.status !== 'sent') {
            throw new Error(result.error || 'Server did not confirm delivery. Check Sent mail before retrying.');
        }
        sentEmails.push({ id: crypto.randomUUID(), email, subject: q.subject, sentAt: new Date().toISOString(), sendNumber: count + 1, status: 'sent' });
        await chrome.storage.local.set({ sentEmails });
        q.sent++; q.error = '';
    } catch (error) {
        q.failed++;
        q.error = error.name === 'AbortError' ? 'Delivery timed out; check Sent mail before retrying.' : error.message;
    } finally { clearTimeout(timeout); }
    q.index++; q.inFlight = false;
    // One recipient per wake; Chrome may delay alarms. No tight polling loop.
    q.nextAttemptAt = Date.now() + Math.max(30000, q.delaySec * 1000);
    await save(q);
    await schedule(q);
}
async function ensureRecoveryAlarm() {
    if (!await chrome.alarms.get(RECOVERY_ALARM)) {
        await chrome.alarms.create(RECOVERY_ALARM, { periodInMinutes: RECOVERY_MINUTES });
    }
}
chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM) serial(tick);
    if (alarm.name === RECOVERY_ALARM) serial(async () => {
        if (!await chrome.alarms.get(ALARM)) await schedule(await load());
    });
});
chrome.runtime.onStartup.addListener(() => serial(async () => schedule(await load())));
chrome.runtime.onInstalled.addListener(() => serial(async () => schedule(await load())));
chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || !message.type?.startsWith('emailQueue:')) return;
    serial(async () => {
        let q = await load();
        if (message.type === 'emailQueue:start') {
            if (q && q.index < q.emails.length) throw new Error('Finish or stop the existing queue first.');
            const p = message.payload;
            if (!p.subject || !p.body || !Array.isArray(p.emails) || !p.emails.length) throw new Error('Missing queue fields.');
            q = { ...p, emails: [...new Set(p.emails.map(e => e.trim().toLowerCase()))],
                index: 0, sent: 0, failed: 0, paused: false, inFlight: false, nextAttemptAt: Date.now() };
        } else if (message.type === 'emailQueue:pause' && q) q.paused = !q.paused;
        else if (message.type === 'emailQueue:stop') q = null;
        await save(q); await schedule(q);
        return { ok: true };
    }).then(respond, error => respond({ error: error.message }));
    return true;
});
// Recreate missing alarms whenever an event wakes this worker.
serial(async () => {
    await ensureRecoveryAlarm();
    if (!await chrome.alarms.get(ALARM)) await schedule(await load());
});
