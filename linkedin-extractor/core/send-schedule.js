// All delivery times use India time, independent of the computer timezone.
const OFFSET = 330 * 60 * 1000;
export function nextSendTime(now = Date.now()) {
    const local = new Date(Number(now) + OFFSET);
    const day = local.getUTCDay();
    const hour = local.getUTCHours();
    if (day > 0 && day < 6 && hour >= 9 && hour < 18) return Number(now);
    local.setUTCHours(9, 0, 0, 0);
    if (hour >= 18) local.setUTCDate(local.getUTCDate() + 1);
    while ([0, 6].includes(local.getUTCDay())) local.setUTCDate(local.getUTCDate() + 1);
    return local.getTime() - OFFSET;
}
export function assertSendWindow(now = Date.now()) {
    const next = nextSendTime(now);
    if (next !== Number(now)) {
        const error = new Error('Delivery allowed Monday–Friday, 09:00–18:00 Asia/Kolkata.');
        error.code = 'OUTSIDE_SEND_WINDOW';
        error.nextAttemptAt = next;
        throw error;
    }
}
