import nodemailer from 'nodemailer';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { emails, subject, body, emailUser, emailPass } = req.body;

  if (!emails?.length || !subject || !body) {
    return res.status(400).json({ error: 'Missing required fields: emails, subject, body' });
  }

  const user = emailUser || process.env.EMAIL_USER;
  const pass = emailPass || process.env.EMAIL_PASS;

  if (!user || !pass) {
    return res.status(500).json({ error: 'Email credentials not provided and no default configured.' });
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    pool: true,
    maxConnections: 1,
    auth: {
      user: user,
      pass: pass,
    },
  });

  const results = [];
  for (const email of emails) {
    try {
      await transporter.sendMail({
        from: user,
        to: email,
        subject,
        text: body,
      });
      results.push({ email, status: 'sent' });
    } catch (err) {
      results.push({ email, status: 'failed', error: err.message });
    }
  }

  const sent = results.filter(r => r.status === 'sent').length;
  const failed = results.filter(r => r.status === 'failed').length;
  res.json({ sent, failed, results });
}
