export const JobSchema = {
    id: "",
    hash: "",
    company: "",
    role: "",
    text: "",
    payout: "",
    postedAt: "",
    emails: [],
    phones: [],
    links: [],
    tags: [],
    createdAt: "",
    experience: "",
    postingTime: "",
    postUrl: "",
    lastSeenAt: "",
    expiresAt: "",
    status: "New",
    notes: "",
    sentToN8n: false,
    emailSent: false,
    batchId: "",
    batchTime: "",
    isLatestBatch: true,
    sendCount: 0
};

export const RootSchema = {
    jobs: [],
    sentEmails: [],
    latestBatchId: "",
    settings: {
        webhook: "",
        emailServerUrl: "http://localhost:3457",
        retentionHours: 720,
        maxEmailSends: 3
    },
    stats: {
        lastExtract: "",
        totalJobs: 0
    }
};
