import nodemailer from 'nodemailer';

export default async function handler(req, res) {
  // CORS setup
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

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
    maxConnections: 5,
    auth: {
      user: user,
      pass: pass,
    },
  });

  const results = await Promise.all(emails.map(async (email) => {
    try {
      await transporter.sendMail({
        from: user,
        to: email,
        subject,
        text: body,
      });
      return { email, status: 'sent' };
    } catch (err) {
      return { email, status: 'failed', error: err.message };
    }
  }));

  const sent = results.filter(r => r.status === 'sent').length;
  const failed = results.filter(r => r.status === 'failed').length;
  res.json({ sent, failed, results });
}
