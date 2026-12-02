import { storage } from '../core/storage.js';
import { searchJobs } from '../utils/search.js';
import { exporter } from '../core/exporter.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { showToast } from '../utils/toast.js';
import { sendToN8n } from '../core/webhook.js';

const state = {
    jobs: [],
    filtered: [],
    selected: new Set(),
    page: 1,
    pageSize: 20,
    settings: {},
    stats: {},
    currentTab: 'present',
    emailCounts: {},
    latestBatchId: ''
};

let activeEmailQueue = null;

async function updateEmailCounts() {
    const sentHistory = await storage.loadSentEmails();
    const counts = {};
    for (const e of sentHistory) {
        const emailStr = typeof e === 'string' ? e : e.email;
        if (emailStr) {
            counts[emailStr] = (counts[emailStr] || 0) + 1;
        }
    }
    state.emailCounts = counts;
}

// ─── Date Parsing & Grouping Helpers ──────────────────────────────────────────

function getJobDateObj(job) {
    if (job.createdAt) {
        const d = new Date(job.createdAt);
        if (!isNaN(d.getTime())) return d;
    }
    if (job.batchTime) {
        const d = new Date(job.batchTime);
        if (!isNaN(d.getTime())) return d;
    }
    if (job.lastSeenAt) {
        const d = new Date(job.lastSeenAt);
        if (!isNaN(d.getTime())) return d;
    }
    if (job.postingTime) {
        const d = new Date(job.postingTime);
        if (!isNaN(d.getTime())) return d;
        const dayMatch = String(job.postingTime).match(/(\d+)\s*d/i);
        if (dayMatch) {
            const daysAgo = parseInt(dayMatch[1], 10);
            const d = new Date();
            d.setDate(d.getDate() - daysAgo);
            return d;
        }
    }
    if (job.postedAt) {
        const d = new Date(job.postedAt);
        if (!isNaN(d.getTime())) return d;
    }
    return new Date();
}

function getJobDateStr(job) {
    const d = getJobDateObj(job);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

function getDaysAgo(dateObj) {
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const targetStart = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate()).getTime();
    return Math.max(0, Math.round((todayStart - targetStart) / (24 * 60 * 60 * 1000)));
}

function formatDateStrLabel(dateStr) {
    if (!dateStr) return 'Unknown Date';
    const parts = dateStr.split('-');
    if (parts.length !== 3) return dateStr;
    const y = parseInt(parts[0], 10);
    const m = parseInt(parts[1], 10) - 1;
    const d = parseInt(parts[2], 10);
    const dateObj = new Date(y, m, d);
    const daysAgo = getDaysAgo(dateObj);
    const formatted = dateObj.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    
    if (daysAgo === 0) return `Today (${formatted})`;
    if (daysAgo === 1) return `Yesterday (${formatted})`;
    if (daysAgo === 2) return `2 Days Ago (${formatted})`;
    if (daysAgo === 3) return `3 Days Ago (${formatted})`;
    if (daysAgo === 4) return `4 Days Ago (${formatted})`;
    return `${daysAgo}d ago (${formatted})`;
}

function formatDateBadge(job) {
    const d = getJobDateObj(job);
    const daysAgo = getDaysAgo(d);
    let label = 'Today';
    if (daysAgo === 1) label = 'Yesterday';
    else if (daysAgo === 2) label = '2d ago';
    else if (daysAgo === 3) label = '3d ago';
    else if (daysAgo === 4) label = '4d ago';
    else if (daysAgo > 4) label = `${daysAgo}d ago`;

    const fullTimestamp = job.createdAt || job.batchTime || d.toISOString();
    return `<span class="date-badge" title="Extracted: ${fullTimestamp}">📅 ${label}</span>`;
}

function getEmailDateGroups(jobs) {
    const dateMap = new Map();
    for (const job of (jobs || [])) {
        const dateStr = getJobDateStr(job);
        if (!dateMap.has(dateStr)) {
            dateMap.set(dateStr, { emails: new Set(), jobs: [] });
        }
        const entry = dateMap.get(dateStr);
        entry.jobs.push(job);
        for (const email of (job.emails || [])) {
            if (email) entry.emails.add(email.toLowerCase());
        }
    }
    return Array.from(dateMap.entries())
        .map(([date, entry]) => ({
            date,
            dateLabel: formatDateStrLabel(date),
            count: entry.emails.size,
            emails: Array.from(entry.emails),
            jobsCount: entry.jobs.length
        }))
        .sort((a, b) => b.date.localeCompare(a.date));
}

function updateToolbarDateFilterOptions() {
    const group = document.getElementById('dateFilterSpecificGroup');
    if (!group) return;
    const dateGroups = getEmailDateGroups(state.jobs);
    group.innerHTML = dateGroups.map(g => {
        return `<option value="date:${g.date}">📅 ${g.dateLabel} (${g.count} email${g.count === 1 ? '' : 's'})</option>`;
    }).join('');
}

// ─── Modal Email Sending Scope State ──────────────────────────────────────────

const modalSendState = {
    scope: 'all', // 'all' (Fully), 'today' (Full Day), '2days', '3days', '4days', 'custom' (Day-Wise), 'selected'
    customDate: '',
    limitMode: 'all', // 'all', 'custom'
    customLimit: 50,
    targetEmails: [],
    eligibleEmails: [],
    skippedCount: 0
};

function updateQueueEstTime() {
    const count = modalSendState.targetEmails.length;
    const delaySec = Math.max(30, parseFloat(document.getElementById('emailDelaySec')?.value) || 30);
    const totalSec = Math.round(count * (delaySec + 1.5));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    const estEl = document.getElementById('queueEstTime');
    if (estEl) {
        estEl.textContent = `Est: ~${mins > 0 ? `${mins}m ` : ''}${secs}s`;
    }
}

function populateModalDateControls() {
    const dayWiseSelect = document.getElementById('modalDayWiseSelect');
    const chipsContainer = document.getElementById('sameDateChips');
    if (!dayWiseSelect || !chipsContainer) return;

    const dateGroups = getEmailDateGroups(state.jobs);
    
    dayWiseSelect.innerHTML = `<option value="">-- Choose a Specific Day / Date --</option>` +
        dateGroups.map(g => `<option value="${g.date}">${g.dateLabel} (${g.count} email${g.count === 1 ? '' : 's'})</option>`).join('');

    chipsContainer.innerHTML = dateGroups.map(g => {
        return `<button type="button" class="date-chip ${modalSendState.customDate === g.date ? 'active' : ''}" data-date="${g.date}" title="Filter sending to ${g.dateLabel}">
            <span>📅 ${g.dateLabel}</span>
            <span class="date-chip-count">${g.count}</span>
        </button>`;
    }).join('');

    const breakdownCountEl = document.getElementById('dateBreakdownCount');
    if (breakdownCountEl) {
        breakdownCountEl.textContent = `${dateGroups.length} date${dateGroups.length === 1 ? '' : 's'} available`;
    }

    chipsContainer.querySelectorAll('.date-chip').forEach(chip => {
        chip.addEventListener('click', () => {
            const date = chip.dataset.date;
            setModalScope('custom', date);
        });
    });
}

function setModalScope(scope, date = '') {
    modalSendState.scope = scope;
    if (date) modalSendState.customDate = date;
    updateModalSendRecipients();
}

function updateModalSendRecipients() {
    let matchingJobs = [];
    const hasSelection = state.selected.size > 0;

    if (modalSendState.scope === 'selected' && hasSelection) {
        matchingJobs = state.filtered.filter(j => state.selected.has(j.id));
    } else if (modalSendState.scope === 'today') {
        matchingJobs = state.jobs.filter(j => getDaysAgo(getJobDateObj(j)) === 0);
    } else if (modalSendState.scope === '2days') {
        matchingJobs = state.jobs.filter(j => getDaysAgo(getJobDateObj(j)) <= 1);
    } else if (modalSendState.scope === '3days') {
        matchingJobs = state.jobs.filter(j => getDaysAgo(getJobDateObj(j)) <= 2);
    } else if (modalSendState.scope === '4days') {
        matchingJobs = state.jobs.filter(j => getDaysAgo(getJobDateObj(j)) <= 3);
    } else if (modalSendState.scope === 'custom') {
        if (modalSendState.customDate) {
            matchingJobs = state.jobs.filter(j => getJobDateStr(j) === modalSendState.customDate);
        } else {
            matchingJobs = state.jobs;
        }
    } else { // 'all' (Fully - Total Mail)
        matchingJobs = state.jobs;
    }

    const rawEmails = [...new Set(matchingJobs.flatMap(j => j.emails || []))];
    const emailCounts = state.emailCounts;
    const eligibleEmails = rawEmails.filter(e => (emailCounts[e] || 0) < 3);
    const skipped = rawEmails.length - eligibleEmails.length;
    modalSendState.eligibleEmails = eligibleEmails;
    modalSendState.skippedCount = skipped;

    let finalEmails = eligibleEmails;
    if (modalSendState.limitMode === 'custom' && modalSendState.customLimit > 0) {
        finalEmails = eligibleEmails.slice(0, modalSendState.customLimit);
    }
    modalSendState.targetEmails = finalEmails;

    const scopeNames = {
        all: '🌐 Fully (Total Mail)',
        today: '📅 Full Day (Today)',
        '2days': '🗓️ Last 2 Days',
        '3days': '🗓️ Last 3 Days',
        '4days': '🗓️ Last 4 Days',
        custom: modalSendState.customDate ? `📆 Day: ${formatDateStrLabel(modalSendState.customDate)}` : '📆 Day-Wise Select',
        selected: '☑️ Selected Posts'
    };

    const currentScopeName = scopeNames[modalSendState.scope] || 'Selected Scope';
    
    const scopeSummaryBadge = document.getElementById('scopeSummaryBadge');
    if (scopeSummaryBadge) {
        scopeSummaryBadge.textContent = `${currentScopeName}: ${eligibleEmails.length} eligible`;
    }

    const emailCountEl = document.getElementById('emailCount');
    if (emailCountEl) {
        emailCountEl.textContent = `Target: ${finalEmails.length} recipient(s) of ${eligibleEmails.length} available${skipped > 0 ? ` (${skipped} skipped — reached 3/3 limit)` : ''}`;
    }

    const scopeTotalQty = document.getElementById('scopeTotalQty');
    if (scopeTotalQty) {
        scopeTotalQty.textContent = eligibleEmails.length;
    }

    const selectedScopeCountsText = document.getElementById('selectedScopeCountsText');
    if (selectedScopeCountsText) {
        selectedScopeCountsText.textContent = `${finalEmails.length} ready to send`;
    }

    document.querySelectorAll('.scope-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.scope === modalSendState.scope);
    });

    const dayWiseRow = document.getElementById('dayWiseSelectorRow');
    if (dayWiseRow) {
        dayWiseRow.style.display = (modalSendState.scope === 'custom') ? 'flex' : 'none';
        const dayWiseSelect = document.getElementById('modalDayWiseSelect');
        if (dayWiseSelect && modalSendState.customDate) {
            dayWiseSelect.value = modalSendState.customDate;
        }
    }

    document.querySelectorAll('.date-chip').forEach(chip => {
        chip.classList.toggle('active', modalSendState.scope === 'custom' && chip.dataset.date === modalSendState.customDate);
    });

    updateQueueEstTime();
}

function applyFilters() {
    const searchTerm = document.getElementById('searchInput') ? document.getElementById('searchInput').value : '';
    let result = searchJobs(state.jobs, searchTerm);

    // 1. Tab filter (Present vs Past)
    result = result.filter(job => {
        if (!job.emails || job.emails.length === 0) {
            return state.currentTab === 'present';
        }
        const isPast = job.emails.every(e => (state.emailCounts[e] || 0) >= 3);
        return state.currentTab === 'past' ? isPast : !isPast;
    });

    // 2. Batch filter (Latest Fetch vs All vs Previous)
    const batchFilterEl = document.getElementById('batchFilter');
    const batchFilterVal = batchFilterEl ? batchFilterEl.value : 'all';
    if (batchFilterVal === 'latest') {
        result = result.filter(job => job.isLatestBatch || (state.latestBatchId && job.batchId === state.latestBatchId));
    } else if (batchFilterVal === 'previous') {
        result = result.filter(job => !job.isLatestBatch && (!state.latestBatchId || job.batchId !== state.latestBatchId));
    }

    // 3. Send count filter (Never sent vs Sent 1-2x vs Max 3x)
    const sendFilterEl = document.getElementById('sendCountFilter');
    const sendFilterVal = sendFilterEl ? sendFilterEl.value : 'all';
    if (sendFilterVal === 'never') {
        result = result.filter(job => !job.emails?.length || job.emails.every(e => (state.emailCounts[e] || 0) === 0));
    } else if (sendFilterVal === 'sent') {
        result = result.filter(job => (job.emails || []).some(e => {
            const c = state.emailCounts[e] || 0;
            return c >= 1 && c < 3;
        }));
    } else if (sendFilterVal === 'max') {
        result = result.filter(job => (job.emails || []).some(e => (state.emailCounts[e] || 0) >= 3));
    }

    // 4. Date filter
    const dateFilterEl = document.getElementById('dateFilter');
    const dateFilterVal = dateFilterEl ? dateFilterEl.value : 'all';
    if (dateFilterVal === 'today') {
        result = result.filter(job => getDaysAgo(getJobDateObj(job)) === 0);
    } else if (dateFilterVal === '2days') {
        result = result.filter(job => getDaysAgo(getJobDateObj(job)) <= 1);
    } else if (dateFilterVal === '3days') {
        result = result.filter(job => getDaysAgo(getJobDateObj(job)) <= 2);
    } else if (dateFilterVal === '4days') {
        result = result.filter(job => getDaysAgo(getJobDateObj(job)) <= 3);
    } else if (dateFilterVal.startsWith('date:')) {
        const targetDate = dateFilterVal.replace('date:', '');
        result = result.filter(job => getJobDateStr(job) === targetDate);
    }

    state.filtered = result;
    const sortVal = document.getElementById('sortSelect') ? document.getElementById('sortSelect').value : 'payout';
    sortJobs(sortVal);
    state.page = 1;
    state.selected.clear();
    render();
}

function mergeDuplicates(jobs) {
    const seen = new Map();
    const merged = [];
    let removed = 0;

    for (const job of jobs) {
        const key = `${(job.company || '').toLowerCase().trim()}|${(job.role || '').toLowerCase().trim()}`;
        if (seen.has(key)) {
            const existing = seen.get(key);
            existing.emails = [...new Set([...(existing.emails || []), ...(job.emails || [])])];
            existing.phones = [...new Set([...(existing.phones || []), ...(job.phones || [])])];
            existing.links = [...new Set([...(existing.links || []), ...(job.links || [])])];
            existing.tags = [...new Set([...(existing.tags || []), ...(job.tags || [])])];
            if (job.payout && (!existing.payout || extractPayoutNumber(job.payout) > extractPayoutNumber(existing.payout))) {
                existing.payout = job.payout;
            }
            if (job.notes && !existing.notes) existing.notes = job.notes;
            removed++;
        } else {
            seen.set(key, job);
            merged.push(job);
        }
    }
    return { merged, removed };
}

async function init() {
    try {
        await storage.cleanup();
        state.jobs = await storage.loadJobs();

        const { merged, removed } = mergeDuplicates(state.jobs);
        if (removed > 0) {
            state.jobs = merged;
            await storage.saveJobs(state.jobs);
            console.log(`[Dedup] Merged ${removed} duplicate(s)`);
        }

        state.settings = await storage.loadSettings();
        state.latestBatchId = await storage.loadLatestBatchId();
        await updateEmailCounts();
        
        updateToolbarDateFilterOptions();
        applyFilters();
        bindEvents();
    } catch (e) {
        console.error('Init error:', e);
        document.body.innerHTML = `<div style="padding:20px;color:#f87171;"><h2>Error</h2><pre>${e.message}\n${e.stack}</pre></div>`;
    }
}

function sortJobs(mode) {
    const sortFn = {
        newest: (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
        payout: (a, b) => extractPayoutNumber(b.payout) - extractPayoutNumber(a.payout),
        company: (a, b) => (a.company || '').localeCompare(b.company || '')
    }[mode] || ((a, b) => 0);
    
    state.filtered.sort(sortFn);
}

function bindEvents() {
    document.getElementById('searchInput').addEventListener('input', () => applyFilters());
    document.getElementById('sortSelect').addEventListener('change', () => applyFilters());
    if (document.getElementById('batchFilter')) {
        document.getElementById('batchFilter').addEventListener('change', () => applyFilters());
    }
    if (document.getElementById('sendCountFilter')) {
        document.getElementById('sendCountFilter').addEventListener('change', () => applyFilters());
    }
    if (document.getElementById('dateFilter')) {
        document.getElementById('dateFilter').addEventListener('change', () => applyFilters());
    }
    if (document.getElementById('btnSelectToday')) {
        document.getElementById('btnSelectToday').addEventListener('click', () => {
            state.selected.clear();
            const todayJobs = state.filtered.filter(j => getDaysAgo(getJobDateObj(j)) === 0);
            if (todayJobs.length === 0) {
                return showToast('No posts found from today', 'error');
            }
            todayJobs.forEach(j => state.selected.add(j.id));
            renderTable();
            showToast(`Selected ${todayJobs.length} post(s) from today`);
        });
    }

    // Modal Date Scope Buttons
    const scopeBtnIds = ['scopeBtnAll', 'scopeBtnToday', 'scopeBtn2Days', 'scopeBtn3Days', 'scopeBtn4Days', 'scopeBtnCustom'];
    scopeBtnIds.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.addEventListener('click', () => {
                const scope = el.dataset.scope;
                setModalScope(scope);
            });
        }
    });

    const modalDayWiseSelect = document.getElementById('modalDayWiseSelect');
    if (modalDayWiseSelect) {
        modalDayWiseSelect.addEventListener('change', (e) => {
            if (e.target.value) {
                setModalScope('custom', e.target.value);
            }
        });
    }

    const qtyModeAll = document.getElementById('qtyModeAll');
    const qtyModeCustom = document.getElementById('qtyModeCustom');
    const sendQuantityLimit = document.getElementById('sendQuantityLimit');

    if (qtyModeAll) {
        qtyModeAll.addEventListener('change', () => {
            if (qtyModeAll.checked) {
                modalSendState.limitMode = 'all';
                if (sendQuantityLimit) sendQuantityLimit.disabled = true;
                updateModalSendRecipients();
            }
        });
    }

    if (qtyModeCustom) {
        qtyModeCustom.addEventListener('change', () => {
            if (qtyModeCustom.checked) {
                modalSendState.limitMode = 'custom';
                if (sendQuantityLimit) {
                    sendQuantityLimit.disabled = false;
                    modalSendState.customLimit = Math.max(1, parseInt(sendQuantityLimit.value, 10) || 50);
                }
                updateModalSendRecipients();
            }
        });
    }

    if (sendQuantityLimit) {
        sendQuantityLimit.addEventListener('input', () => {
            modalSendState.customLimit = Math.max(1, parseInt(sendQuantityLimit.value, 10) || 1);
            updateModalSendRecipients();
        });
    }

    document.getElementById('tabPresent').addEventListener('click', () => {
        state.currentTab = 'present';
        document.getElementById('tabPresent').classList.add('active');
        document.getElementById('tabPast').classList.remove('active');
        applyFilters();
    });

    document.getElementById('tabPast').addEventListener('click', () => {
        state.currentTab = 'past';
        document.getElementById('tabPast').classList.add('active');
        document.getElementById('tabPresent').classList.remove('active');
        applyFilters();
    });

    document.getElementById('selectAll').addEventListener('change', (e) => {
        const checkboxes = document.querySelectorAll('.row-checkbox');
        checkboxes.forEach(cb => {
            cb.checked = e.target.checked;
            if (e.target.checked) state.selected.add(cb.value);
            else state.selected.delete(cb.value);
        });
    });

    document.getElementById('btnExportAll').addEventListener('click', () => {
        exporter.downloadCSV(state.jobs);
        showToast('Exported All as CSV');
    });

    document.getElementById('btnExportSelected').addEventListener('click', () => {
        const selectedJobs = state.filtered.filter(j => state.selected.has(j.id));
        if(selectedJobs.length === 0) return showToast('No jobs selected', 'error');
        exporter.downloadExcel(selectedJobs);
        showToast('Exported Selected as Excel');
    });

    document.getElementById('btnCopyEmails').addEventListener('click', async () => {
        const selectedJobs = state.filtered.filter(j => state.selected.has(j.id));
        const emails = selectedJobs.flatMap(j => j.emails);
        if(emails.length === 0) return showToast('No emails found in selection', 'error');
        await copyToClipboard(emails.join(', '));
        showToast('Copied emails to clipboard');
    });

    document.getElementById('btnSendN8n').addEventListener('click', async () => {
        const selectedJobs = state.filtered.filter(j => state.selected.has(j.id));
        if(selectedJobs.length === 0) return showToast('No jobs selected', 'error');
        if(!state.settings.webhook) return showToast('Webhook URL not configured in Settings', 'error');
        try {
            await sendToN8n(selectedJobs, state.settings.webhook);
            showToast('Sent to n8n successfully');
        } catch(e) {
            showToast(e.message, 'error');
        }
    });

    document.getElementById('btnSettings').addEventListener('click', () => {
        document.getElementById('settingsWebhook').value = state.settings.webhook || '';
        document.getElementById('settingsEmailUrl').value = state.settings.emailServerUrl || 'http://localhost:3457';
        document.getElementById('settingsEmailUser').value = state.settings.emailUser || '';
        document.getElementById('settingsEmailPass').value = state.settings.emailPass || '';
        document.getElementById('settingsModal').classList.remove('hidden');
    });

    document.getElementById('closeSettings').addEventListener('click', () => {
        document.getElementById('settingsModal').classList.add('hidden');
    });

    document.getElementById('btnSaveSettings').addEventListener('click', async () => {
        state.settings.webhook = document.getElementById('settingsWebhook').value.trim();
        state.settings.emailServerUrl = document.getElementById('settingsEmailUrl').value.trim();
        state.settings.emailUser = document.getElementById('settingsEmailUser').value.trim();
        state.settings.emailPass = document.getElementById('settingsEmailPass').value.trim();
        await storage.saveSettings(state.settings);
        document.getElementById('settingsModal').classList.add('hidden');
        showToast('Settings saved');
    });

    document.getElementById('btnMergeDuplicates').addEventListener('click', async () => {
        const { merged, removed } = mergeDuplicates(state.jobs);
        if (removed === 0) return showToast('No duplicates found');
        state.jobs = merged;
        state.filtered = [...state.jobs];
        await storage.saveJobs(state.jobs);
        render();
        showToast(`Merged ${removed} duplicate(s) into ${merged.length} entries`);
    });

    if (document.getElementById('btnSelectLatestBatch')) {
        document.getElementById('btnSelectLatestBatch').addEventListener('click', () => {
            state.selected.clear();
            let count = 0;
            state.filtered.forEach(job => {
                const isLatest = job.isLatestBatch || (state.latestBatchId && job.batchId === state.latestBatchId);
                if (isLatest) {
                    state.selected.add(job.id);
                    count++;
                }
            });
            renderTable();
            if (count > 0) {
                showToast(`⚡ Selected ${count} job(s) from latest fetch`);
            } else {
                showToast(`No latest batch jobs found in current view`, 'warn');
            }
        });
    }

    if (document.getElementById('btnClearAllJobs')) {
        document.getElementById('btnClearAllJobs').addEventListener('click', async () => {
            const confirmed = confirm('⚠️ Are you sure you want to clear ALL extracted posts? This will reset the jobs list.\n(Your email sending history will be preserved)');
            if (!confirmed) return;
            await storage.clearJobs();
            state.jobs = [];
            state.filtered = [];
            state.selected.clear();
            applyFilters();
            showToast('All extracted posts cleared');
        });
    }

    document.getElementById('btnSendEmail').addEventListener('click', () => {
        if (state.selected.size > 0) {
            modalSendState.scope = 'selected';
        } else {
            modalSendState.scope = 'all';
        }

        populateModalDateControls();
        updateModalSendRecipients();

        if (!modalSendState.eligibleEmails.length && !modalSendState.targetEmails.length) {
            return showToast('No emails found to send in selected scope', 'error');
        }

        chrome.storage.local.get('emailQueue').then(data => renderPersistentQueue(data.emailQueue));
        document.getElementById('emailDelaySec').oninput = updateQueueEstTime;

        if (!activeEmailQueue || !activeEmailQueue.running) {
            document.getElementById('emailSubject').value = '';
            document.getElementById('emailBody').value = '';
            document.getElementById('emailProgress').textContent = '';
            document.getElementById('emailProgressCard').style.display = 'none';
            document.getElementById('queueMiniLog').innerHTML = '';
            document.getElementById('btnPauseResumeEmailQueue').style.display = 'none';
            document.getElementById('btnStopEmailQueue').style.display = 'none';
            document.getElementById('btnSendEmailsSubmit').style.display = 'inline-block';
            document.getElementById('btnSendEmailsSubmit').disabled = false;
            document.getElementById('btnSendEmailsSubmit').textContent = '🚀 Start Sending Queue';
            document.getElementById('emailSubject').disabled = false;
            document.getElementById('emailBody').disabled = false;
        }
        document.getElementById('sendEmailModal').classList.remove('hidden');
    });

    // ⚡ Auto-Fill Internship Application
    document.getElementById('btnAutoFill').addEventListener('click', () => {
        document.getElementById('emailSubject').value = ' Internship Application — 2 Years Paid internship Experience | Backend, Server & Cost Optimization';

        document.getElementById('emailBody').value = `Hello Hiring Team,

I hope this message finds you well.

My name is Shivam Gupta, and I'm reaching out to express my strong interest in an internship opportunity with your organization.

i completed couple of internship in backend in medzillo , smc , curozip , nf3 , csi 

Portfolio  →  https://port-folio-9ob2.onrender.com
GitHub     →  https://github.com/shivam543210
LinkedIn   →  https://www.linkedin.com/in/shivam-gupta-bb1767304/
Resume   https://drive.google.com/file/d/1fQIY4hAmjvNPYYL0aMkMVBF2FngFNVH2/view?usp=sharing


Warm regards,
Shivam Gupta
9305302337
📧 shivam.dev.pro.2@gmail.com
🔗 linkedin.com/in/shivam-gupta-bb1767304`;

        showToast('✅ Auto-filled! Review and send.');
    });

    // 💻 Auto-Fill Full Stack Developer Application
    document.getElementById('btnAutoFillFullStack').addEventListener('click', () => {
        document.getElementById('emailSubject').value = '💻 Full Stack Developer Application — 2 Years Paid Experience | React, Node.js & Backend Systems';

        document.getElementById('emailBody').value = `Hello Hiring Team,

I hope this message finds you well.

My name is Shivam Gupta, and I'm reaching out to express my strong interest in a Full Stack Developer opportunity with your organization.

Over the past 2 years, I have worked as a paid intern across multiple product-based companies, building and shipping real-world full stack applications from scratch:

✅ Frontend Development — Built responsive UIs using React.js & modern JavaScript
✅ Backend Engineering — Developed REST APIs, optimized databases, handled server-side logic
✅ Deployment & DevOps — Managed CI/CD pipelines, cloud deployments, and server infrastructure
✅ Cost Optimization — Reduced cloud/deployment costs significantly across projects
✅ End-to-End Ownership — Delivered complete features independently, from design to production


🏢 Medzillo        → https://medzillo.in
   Full stack development, backend APIs & server management

🏢 SMC             → System architecture & backend optimization
🏢 Curozip         → Full-stack product engineering
🏢 NF3             → Infrastructure, deployment & cost reduction

━━━━━━━━━━━━━━━━━━━━━━━━
  MY WORK
━━━━━━━━━━━━━━━━━━━━━━━━

🌐 Portfolio  →  https://port-folio-9ob2.onrender.com
💻 GitHub     →  https://github.com/shivam543210
🔗 LinkedIn   →  https://www.linkedin.com/in/shivam-gupta-bb1767304/
📄 Resume     →  https://drive.google.com/file/d/1fQIY4hAmjvNPYYL0aMkMVBF2FngFNVH2/view?usp=sharing



I bring practical, shipped experience — not just theory. I have worked on real products used by real users, and I'm highly motivated to contribute to your team from day one.

Looking forward to hearing from you!

Warm regards,
Shivam Gupta
9305302337
📧 shivam.dev.pro.2@gmail.com
🔗 linkedin.com/in/shivam-gupta-bb1767304`;

        showToast('✅ Full Stack template filled! Review and send.');
    });


    function appendQueueLog(msg, type = 'info') {
        const miniLog = document.getElementById('queueMiniLog');
        if (!miniLog) return;
        const time = new Date().toLocaleTimeString();
        const entry = document.createElement('div');
        const colors = { ok: '#4ade80', error: '#f87171', warn: '#fbbf24', info: '#94a3b8' };
        entry.style.color = colors[type] || '#aaa';
        entry.textContent = `[${time}] ${msg}`;
        miniLog.appendChild(entry);
        miniLog.scrollTop = miniLog.scrollHeight;
    }

    document.getElementById('closeSendEmail').addEventListener('click', () => {
        if (activeEmailQueue && activeEmailQueue.running) {
            const leave = confirm('⚠️ Email queue is actively sending in the background. Are you sure you want to close this window?\n(The queue will keep running until finished or stopped)');
            if (!leave) return;
        }
        document.getElementById('sendEmailModal').classList.add('hidden');
    });

    async function queueCommand(type, payload) {
        try {
            const result = await chrome.runtime.sendMessage({ type: 'emailQueue:' + type, payload });
            if (result?.error) throw new Error(result.error);
        } catch (error) { showToast(error.message, 'error'); }
    }
    document.getElementById('btnPauseResumeEmailQueue').addEventListener('click', () => queueCommand('pause'));
    document.getElementById('btnStopEmailQueue').addEventListener('click', () => queueCommand('stop'));
    document.getElementById('btnSendEmailsSubmit').addEventListener('click', async () => {
        updateModalSendRecipients();
        const emails = modalSendState.targetEmails;
        const subject = document.getElementById('emailSubject').value.trim();
        const body = document.getElementById('emailBody').value.trim();
        if (!emails?.length || !subject || !body) return showToast('Recipients, subject and body are required', 'error');
        let endpoint = (state.settings.emailServerUrl || 'http://localhost:3457').replace(/\/$/, '');
        if (!endpoint.endsWith('/send-emails')) endpoint += '/api/send-emails';
        await queueCommand('start', { emails, subject, body, endpoint,
            delaySec: Math.max(30, Number(document.getElementById('emailDelaySec').value) || 30) });
    });
    document.getElementById('btnOverviewPause').addEventListener('click', () => queueCommand('pause'));
    document.getElementById('btnOverviewStop').addEventListener('click', () => queueCommand('stop'));
    function renderQueueOverview(q) {
        const total = q?.emails.length || 0;
        const pending = Math.max(0, total - (q?.index || 0));
        const sending = q?.inFlight && pending ? 1 : 0;
        const active = pending > 0;
        const text = (id, value) => { document.getElementById(id).textContent = value; };
        text('queueOverviewWaiting', pending - sending);
        text('queueOverviewSending', sending);
        text('queueOverviewSent', q?.sent || 0);
        text('queueOverviewFailed', q?.failed || 0);
        text('queueOverviewTotal', total);
        text('queueOverviewPending', pending);
        text('queueOverviewStatus', !q ? 'No active queue' : !active ? 'Completed' : q.paused ? 'Paused' : sending ? 'Sending' : 'Scheduled');
        text('queueOverviewNext', !q ? 'Add emails using Send Email to start a queue.' : !active
            ? 'Queue finished. Failed or unconfirmed emails need review before retrying.' : q.paused
            ? 'Delivery is paused. Resume when ready.' : sending
            ? 'Sending to ' + q.emails[q.index] : 'Next attempt: ' + new Date(q.nextAttemptAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST. Delivery Mon–Fri, 9 AM–6 PM.');
        const error = document.getElementById('queueOverviewError');
        error.textContent = q?.error || '';
        error.hidden = !q?.error;
        for (const id of ['btnOverviewPause', 'btnOverviewStop']) document.getElementById(id).hidden = !active;
        text('btnOverviewPause', q?.paused ? 'Resume' : 'Pause');
        text('queueOverviewSubject', q ? 'Subject: ' + q.subject : '');
        const list = document.getElementById('queueOverviewRecipients');
        list.replaceChildren();
        for (let i = q?.index || 0; i < Math.min(total, (q?.index || 0) + 100); i++) {
            const item = document.createElement('li');
            item.textContent = q.emails[i] + (i === q.index && sending ? ' — sending' : '');
            list.appendChild(item);
        }
        text('queueOverviewMore', pending > 100 ? 'Showing the next 100 of ' + pending + ' pending recipients.' : '');
    }
    function renderPersistentQueue(q) {
        renderQueueOverview(q);
        const running = !!q && q.index < q.emails.length;
        activeEmailQueue = q ? { ...q, running } : null;
        document.getElementById('emailProgressCard').style.display = q ? 'block' : 'none';
        document.getElementById('btnSendEmailsSubmit').style.display = running ? 'none' : 'inline-block';
        document.getElementById('btnPauseResumeEmailQueue').style.display = running ? 'inline-block' : 'none';
        document.getElementById('btnPauseResumeEmailQueue').textContent = q?.paused ? '▶ Resume' : '⏸ Pause';
        document.getElementById('btnStopEmailQueue').style.display = running ? 'inline-block' : 'none';
        document.getElementById('emailSubject').disabled = running;
        document.getElementById('emailBody').disabled = running;
        if (!q) return;
        const total = q.emails.length;
        const pct = Math.round(q.index / total * 100);
        document.getElementById('metricQueueTotal').textContent = total;
        document.getElementById('metricQueueSent').textContent = q.sent;
        document.getElementById('metricQueueFailed').textContent = q.failed;
        document.getElementById('metricQueueLeft').textContent = total - q.index;
        document.getElementById('queueProgressBar').style.width = pct + '%';
        document.getElementById('queuePercent').textContent = pct + '%';
        document.getElementById('queueStatusTitle').textContent = !running ? 'Queue completed' : q.paused ? 'Queue paused' : 'Queue scheduled';
        document.getElementById('queueStepText').textContent = q.error || (running
            ? 'Next attempt: ' + new Date(q.nextAttemptAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST · Mon–Fri 09:00–18:00 · Arc and mail server must be running.'
            : q.sent + ' sent, ' + q.failed + ' failed.');
    }
    chrome.storage.local.get('emailQueue').then(data => renderPersistentQueue(data.emailQueue));
    chrome.storage.onChanged.addListener(async (changes, area) => {
        if (area !== 'local') return;
        if (changes.emailQueue) renderPersistentQueue(changes.emailQueue.newValue);
        if (changes.sentEmails) { await updateEmailCounts(); render(); updateModalSendRecipients(); }
    });

    if (document.getElementById('btnViewHistory')) {
        document.getElementById('btnViewHistory').addEventListener('click', showEmailHistoryModal);
    }

    if (document.getElementById('closeEmailHistory')) {
        document.getElementById('closeEmailHistory').addEventListener('click', () => {
            document.getElementById('emailHistoryModal').classList.add('hidden');
        });
    }

    if (document.getElementById('histSearchInput')) {
        document.getElementById('histSearchInput').addEventListener('input', async () => {
            const sentHistory = await storage.loadSentEmails();
            renderEmailHistoryTable(sentHistory);
        });
    }

    if (document.getElementById('btnHistExportCSV')) {
        document.getElementById('btnHistExportCSV').addEventListener('click', async () => {
            const sentHistory = await storage.loadSentEmails();
            if (sentHistory.length === 0) return showToast('No email history found.', 'error');
            exportHistoryToCSV(sentHistory);
        });
    }

    if (document.getElementById('btnHistExportJSON')) {
        document.getElementById('btnHistExportJSON').addEventListener('click', async () => {
            const sentHistory = await storage.loadSentEmails();
            if (sentHistory.length === 0) return showToast('No email history found.', 'error');
            const blob = new Blob([JSON.stringify(sentHistory, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            chrome.downloads.download({ url, filename: `sent_emails_history_${new Date().toISOString().slice(0, 10)}.json` });
            showToast('Downloaded Email History JSON');
        });
    }

    if (document.getElementById('btnHistClear')) {
        document.getElementById('btnHistClear').addEventListener('click', async () => {
            if (!confirm('⚠️ Are you sure you want to clear all email history? Send counts will reset to 0.')) return;
            await storage.clearSentEmails();
            await updateEmailCounts();
            applyFilters();
            showEmailHistoryModal();
            showToast('Email history cleared');
        });
    }

    document.getElementById('btnPrev').addEventListener('click', () => {
        if (state.page > 1) { state.page--; render(); }
    });

    document.getElementById('btnNext').addEventListener('click', () => {
        const maxPage = Math.ceil(state.filtered.length / state.pageSize);
        if (state.page < maxPage) { state.page++; render(); }
    });

    document.getElementById('closeModal').addEventListener('click', () => {
        document.getElementById('viewModal').classList.add('hidden');
    });

    document.getElementById('btnOpenPost').addEventListener('click', () => {
        const url = document.getElementById('btnOpenPost').dataset.url;
        if (url) chrome.tabs.create({ url });
    });

    // Delegated events for dynamic table rows
    document.getElementById('tableBody').addEventListener('click', (e) => {
        if (e.target.classList.contains('btn-view')) {
            const id = e.target.dataset.id;
            const job = state.jobs.find(j => j.id === id);
            if (job) showModal(job);
        }
    });

    document.getElementById('tableBody').addEventListener('change', async (e) => {
        if (e.target.classList.contains('row-checkbox')) {
            if (e.target.checked) state.selected.add(e.target.value);
            else state.selected.delete(e.target.value);
        } else if (e.target.classList.contains('select-status')) {
            const id = e.target.dataset.id;
            const job = state.jobs.find(j => j.id === id);
            if (job) {
                job.status = e.target.value;
                await storage.saveJobs(state.jobs);
            }
        }
    });
}

function showModal(job) {
    document.getElementById('modalCompany').innerText = job.company;
    document.getElementById('modalRole').innerText = job.role;
    document.getElementById('modalPost').innerText = job.post || 'No content found.';

    const meta = [];
    if (job.payout) meta.push(`<strong>Payout:</strong> ${job.payout}`);
    if (job.location) meta.push(`<strong>Location:</strong> ${job.location}`);
    if (job.experience) meta.push(`<strong>Experience:</strong> ${job.experience}`);
    if (job.postingTime || job.postedAt) meta.push(`<strong>Posted:</strong> ${job.postingTime || job.postedAt}`);
    document.getElementById('modalMeta').innerHTML = meta.join(' &bull; ');

    const links = [];
    if (job.postUrl) links.push(`<a href="${job.postUrl}" target="_blank">View LinkedIn Post</a>`);
    if (job.applyLink) links.push(`<a href="${job.applyLink}" target="_blank">Apply Here</a>`);
    if (job.links && job.links.length) {
        job.links.forEach(l => {
            if (l !== job.postUrl && l !== job.applyLink) {
                links.push(`<a href="${l}" target="_blank">${l.length > 50 ? l.substring(0, 50) + '...' : l}</a>`);
            }
        });
    }
    document.getElementById('modalLinks').innerHTML = links.length ? links.join(' | ') : '';

    const openBtn = document.getElementById('btnOpenPost');
    const postUrl = job.postUrl || job.applyLink || (job.links && job.links[0]) || '';
    if (postUrl) {
        openBtn.style.display = 'inline-block';
        openBtn.dataset.url = postUrl;
        openBtn.innerText = postUrl === job.postUrl ? 'Open LinkedIn Post' : 'Open Link';
    } else {
        openBtn.style.display = 'none';
    }

    document.getElementById('viewModal').classList.remove('hidden');
}

function extractPayoutNumber(payoutStr) {
    if (!payoutStr) return 0;
    let numStr = payoutStr.replace(/[^0-9.]/g, '');
    let num = parseFloat(numStr) || 0;
    let lowerStr = payoutStr.toLowerCase();
    if (lowerStr.includes('lpa') || lowerStr.includes('lakh')) num *= 100000;
    if (lowerStr.includes('cr') || lowerStr.includes('crore')) num *= 10000000;
    if (lowerStr.includes('k')) num *= 1000;
    if (lowerStr.includes('m') && !lowerStr.includes('mo')) num *= 1000000;
    return num;
}

function render() {
    renderMetrics();
    renderTable();
    renderPagination();
}

function renderMetrics() {
    const total = state.jobs.length;
    const allEmails = state.jobs.flatMap(j => j.emails || []);
    const uniqueEmails = new Set(allEmails).size;
    const latestBatchJobs = state.jobs.filter(j => j.isLatestBatch || (state.latestBatchId && j.batchId === state.latestBatchId)).length;
    const todayJobs = state.jobs.filter(j => getDaysAgo(getJobDateObj(j)) === 0);
    const todayEmails = new Set(todayJobs.flatMap(j => j.emails || [])).size;
    
    let neverSent = 0;
    let partialSent = 0;
    let maxSent = 0;
    for (const email of new Set(allEmails)) {
        const c = state.emailCounts[email] || 0;
        if (c === 0) neverSent++;
        else if (c < 3) partialSent++;
        else maxSent++;
    }

    document.getElementById('metricsCards').innerHTML = `
        <div class="metric-card"><h3>Total Posts</h3><p>${total}</p></div>
        <div class="metric-card"><h3>Unique Emails</h3><p>${uniqueEmails}</p></div>
        <div class="metric-card" style="border-color: #0d9488;"><h3>📅 Today's Emails</h3><p style="color:#14b8a6;">${todayEmails}</p></div>
        <div class="metric-card" style="border-color: #059669;"><h3>⚡ Latest Fetch</h3><p style="color:#10b981;">${latestBatchJobs}</p></div>
        <div class="metric-card"><h3>Sent 1-2x</h3><p style="color:#38bdf8;">${partialSent}</p></div>
        <div class="metric-card"><h3>Max 3x Sent</h3><p style="color:#f87171;">${maxSent}</p></div>
    `;
}

function renderEmailBadge(email, count) {
    let badgeClass = 'badge-count-0';
    let text = '0/3';
    let label = 'Never sent (0/3)';
    if (count === 1) {
        badgeClass = 'badge-count-1';
        text = '1/3';
        label = 'Sent 1 time (1/3)';
    } else if (count === 2) {
        badgeClass = 'badge-count-2';
        text = '2/3';
        label = 'Sent 2 times (2/3)';
    } else if (count >= 3) {
        badgeClass = 'badge-count-3';
        text = '3/3 (Max)';
        label = 'Reached maximum limit of 3 sends';
    }
    return `
        <div class="email-item">
            <span class="email-text">${email}</span>
            <span class="send-badge ${badgeClass}" data-email="${email}" title="${label}">${text}</span>
        </div>
    `;
}

function renderTable() {
    const start = (state.page - 1) * state.pageSize;
    const end = start + state.pageSize;
    const paginated = state.filtered.slice(start, end);

    const tbody = document.getElementById('tableBody');
    tbody.innerHTML = paginated.map(job => {
        const emailBadges = (job.emails && job.emails.length > 0)
            ? job.emails.map(e => renderEmailBadge(e, state.emailCounts[e] || 0)).join('')
            : '<span style="color:#666;font-style:italic;font-size:12px;">No email</span>';

        const isLatest = job.isLatestBatch || (state.latestBatchId && job.batchId === state.latestBatchId);
        const batchBadge = isLatest
            ? `<span class="badge-new-batch" title="Extracted in latest fetch">⚡ Latest</span>`
            : `<span class="badge-past-batch" title="From previous extraction">Previous</span>`;

        const dateBadge = formatDateBadge(job);

        return `
            <tr>
                <td><input type="checkbox" class="row-checkbox" value="${job.id}" ${state.selected.has(job.id) ? 'checked' : ''}></td>
                <td>${dateBadge}</td>
                <td><strong>${job.company || 'Unknown'}</strong></td>
                <td>${job.role || 'Unknown'}</td>
                <td><div class="email-list-container">${emailBadges}</div></td>
                <td>${batchBadge}</td>
                <td>${job.phones ? job.phones.join(', ') : ''}</td>
                <td>${job.links ? job.links.map(l => `<a href="${l}" target="_blank" title="${l}">Apply</a>`).join(' ') : ''}</td>
                <td>${job.payout || ''}</td>
                <td>${job.postingTime || job.postedAt || ''}</td>
                <td>${job.tags ? job.tags.map(t => `<span class="tag">${t}</span>`).join('') : ''}</td>
                <td>
                    <select class="select-status" data-id="${job.id}">
                        <option value="New" ${job.status==='New'?'selected':''}>New</option>
                        <option value="Applied" ${job.status==='Applied'?'selected':''}>Applied</option>
                        <option value="Exported" ${job.status==='Exported'?'selected':''}>Exported</option>
                    </select>
                </td>
                <td><input type="text" value="${job.notes || ''}" placeholder="Notes..." disabled></td>
                <td><button class="btn-view" data-id="${job.id}">View</button></td>
            </tr>
        `;
    }).join('');
}

function renderPagination() {
    const maxPage = Math.ceil(state.filtered.length / state.pageSize) || 1;
    document.getElementById('pageInfo').innerText = `Page ${state.page} of ${maxPage}`;
    document.getElementById('btnPrev').disabled = state.page === 1;
    document.getElementById('btnNext').disabled = state.page === maxPage;
}

// ─── Email History Modal Functions ─────────────────────────────────────────

async function showEmailHistoryModal() {
    const sentHistory = await storage.loadSentEmails();
    document.getElementById('emailHistoryModal').classList.remove('hidden');
    renderEmailHistoryTable(sentHistory);
}

function renderEmailHistoryTable(history) {
    const searchVal = (document.getElementById('histSearchInput')?.value || '').toLowerCase().trim();
    
    // Group history by email
    const emailMap = new Map();
    for (const item of history) {
        const email = typeof item === 'string' ? item : item.email;
        if (!email) continue;
        if (!emailMap.has(email)) {
            emailMap.set(email, []);
        }
        emailMap.get(email).push(item);
    }

    const totalSends = history.length;
    const uniqueRecipients = emailMap.size;
    let maxedCount = 0;
    emailMap.forEach((sends) => {
        if (sends.length >= 3) maxedCount++;
    });

    document.getElementById('histMetricTotal').textContent = totalSends;
    document.getElementById('histMetricUnique').textContent = uniqueRecipients;
    document.getElementById('histMetricMaxed').textContent = maxedCount;

    // Filter items
    let filtered = history.filter(item => {
        if (!searchVal) return true;
        const email = (typeof item === 'string' ? item : item.email || '').toLowerCase();
        const subject = (item.subject || '').toLowerCase();
        const company = (item.company || '').toLowerCase();
        return email.includes(searchVal) || subject.includes(searchVal) || company.includes(searchVal);
    });

    // Sort newest sent first
    filtered.sort((a, b) => new Date(b.sentAt || 0) - new Date(a.sentAt || 0));

    const tbody = document.getElementById('histTableBody');
    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" style="text-align:center;padding:25px;color:#666;">No email history matching your search.</td></tr>`;
        return;
    }

    tbody.innerHTML = filtered.map(item => {
        const email = typeof item === 'string' ? item : item.email;
        const count = emailMap.get(email)?.length || 1;
        const dateStr = item.sentAt ? new Date(item.sentAt).toLocaleString() : 'N/A';
        const subject = item.subject || '—';
        const badgeClass = count >= 3 ? 'badge-count-3' : `badge-count-${count}`;
        const badgeText = count >= 3 ? '3/3 (Max)' : `${count}/3`;

        return `
            <tr style="border-bottom:1px solid #262626;">
                <td style="padding:10px; color:#e0e0e0; font-family:monospace; font-size:13px;">${email}</td>
                <td style="padding:10px; text-align:center;"><span class="send-badge ${badgeClass}">${badgeText}</span></td>
                <td style="padding:10px; color:#aaa; font-size:12px;">${dateStr}</td>
                <td style="padding:10px; color:#ccc; max-width:260px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${subject}">${subject}</td>
            </tr>
        `;
    }).join('');
}

function exportHistoryToCSV(history) {
    const headers = ['Email', 'Send Count', 'Company', 'Role', 'Last Sent At', 'Subject'];
    const rows = history.map(item => {
        const email = typeof item === 'string' ? item : item.email;
        const count = state.emailCounts[email] || 1;
        const company = (item.company || '').replace(/"/g, '""');
        const role = (item.role || '').replace(/"/g, '""');
        const date = item.sentAt || '';
        const subject = (item.subject || '').replace(/"/g, '""');
        return `"${email}",${count},"${company}","${role}","${date}","${subject}"`;
    });
    const csvContent = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    chrome.downloads.download({ url, filename: `email_sent_history_${new Date().toISOString().slice(0, 10)}.csv` });
    showToast('Exported Email History CSV');
}

init();

