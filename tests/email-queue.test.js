import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { nextSendTime, assertSendWindow } from '../linkedin-extractor/core/send-schedule.js';

test('IST weekday boundaries and weekend rollover', () => {
    for (const [input, expected] of [
        ['2026-12-04T12:29:59Z', '2026-12-04T12:29:59Z'],
        ['2026-12-04T12:30:00Z', '2026-12-07T03:30:00Z'],
        ['2026-12-05T06:00:00Z', '2026-12-07T03:30:00Z'],
        ['2026-12-06T06:00:00Z', '2026-12-07T03:30:00Z'],
        ['2026-12-07T03:29:59Z', '2026-12-07T03:30:00Z'],
        ['2026-12-07T03:30:00Z', '2026-12-07T03:30:00Z']
    ]) assert.equal(nextSendTime(Date.parse(input)), Date.parse(expected));
    assert.throws(() => assertSendWindow(Date.parse('2026-12-05T06:00:00Z')), { code: 'OUTSIDE_SEND_WINDOW' });
});

test('persistent worker schedules, delivers, pauses and recovers interrupted requests', async () => {
    let now = Date.parse('2026-12-04T18:00:00Z');
    const data = { settings: {}, sentEmails: [] };
    let alarm, calls = 0;
    const listeners = {};
    class Clock extends Date { static now() { return now; } }
    const chrome = {
        storage: { local: { get: async () => structuredClone(data), set: async x => Object.assign(data, structuredClone(x)) } },
        alarms: { clear: async () => { alarm = null; }, create: async (name, options) => { alarm = options; }, get: async () => alarm,
            onAlarm: { addListener: fn => { listeners.alarm = fn; } } },
        runtime: { id: 'extension', onStartup: { addListener() {} }, onInstalled: { addListener() {} },
            onMessage: { addListener: fn => { listeners.message = fn; } } }
    };
    const context = vm.createContext({ chrome, Date: Clock, nextSendTime: time => nextSendTime(time ?? now),
        console, setTimeout, clearTimeout, AbortController, crypto: { randomUUID: () => 'test-id' },
        fetch: async () => { calls++; return { ok: true, json: async () => ({ sent: 1, results: [{ status: 'sent' }] }) }; } });
    const source = readFileSync(new URL('../linkedin-extractor/background.js', import.meta.url), 'utf8').replace(/^import .*\n/, '');
    vm.runInContext(source, context);
    await vm.runInContext('chain', context);
    const command = (type, payload) => new Promise(resolve => listeners.message({ type: 'emailQueue:' + type, payload }, { id: 'extension' }, resolve));
    assert.equal((await command('start', { emails: ['A@example.com', 'a@example.com', 'b@example.com'], subject: 'Test', body: 'Body', endpoint: 'http://localhost/api/send-emails', delaySec: 30 })).ok, true);
    assert.equal(data.emailQueue.emails.length, 2);
    assert.equal(alarm.when, Date.parse('2026-12-07T03:30:00Z'));
    await vm.runInContext('tick()', context);
    assert.equal(calls, 0);
    await command('pause');
    assert.equal(alarm, null);
    await command('pause');
    now = Date.parse('2026-12-07T03:30:00Z');
    await vm.runInContext('tick()', context);
    assert.equal(calls, 1);
    assert.equal(data.emailQueue.sent, 1);
    assert.equal(data.sentEmails.length, 1);
    data.emailQueue.inFlight = true;
    now += 60000;
    await vm.runInContext('tick()', context);
    assert.equal(calls, 1);
    assert.equal(data.emailQueue.failed, 1);
    assert.equal(alarm, null);
    await command('stop');
    assert.equal(data.emailQueue, null);
});
