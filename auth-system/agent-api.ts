/**
 * Narrow machine API for reviewing access requests.
 * Can only list pending requests and approve one of them: no role changes, no unblocking.
 * Disabled unless ACCESS_AGENT_TOKEN (at least 32 characters) is set.
 */
import crypto from 'crypto';
import express from 'express';

type Deps = {
  pool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
  grantAccess: (email: string) => Promise<void>;
  token?: string;
};

const PENDING = "role = 'user' AND access_requested = true";

// The agent decides about notifications while it keeps polling. If it goes quiet (or the
// server just restarted), the server notifies the admin itself again.
const WATCH_WINDOW_MS = 45 * 60 * 1000;
let lastPollAt = 0;
export const agentIsWatching = (now = Date.now()) => now - lastPollAt < WATCH_WINDOW_MS;

export function isValidAgentToken(header: string | undefined, token: string | undefined): boolean {
  if (!token || token.length < 32 || !header?.startsWith('Bearer ')) return false;
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(hash(header.slice('Bearer '.length)), hash(token));
}

export function createAgentHandlers({ pool, grantAccess, token = process.env.ACCESS_AGENT_TOKEN }: Deps) {
  const auth: express.RequestHandler = (req, res, next) => {
    if (!isValidAgentToken(req.headers.authorization, token)) return void res.status(401).json({ error: 'unauthorized' });
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  const list: express.RequestHandler = async (_req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT email, name, created_at FROM users WHERE ${PENDING} ORDER BY created_at`
      );
      lastPollAt = Date.now();
      res.json({ requests: rows });
    } catch (err) {
      console.error('[AgentAPI] list failed:', err);
      res.status(500).json({ error: 'internal' });
    }
  };

  const approve: express.RequestHandler = async (req, res) => {
    const email = req.body?.email;
    if (typeof email !== 'string' || !email) return void res.status(400).json({ error: 'email required' });
    try {
      const { rows } = await pool.query(`SELECT email FROM users WHERE email = $1 AND ${PENDING}`, [email]);
      if (!rows.length) return void res.status(409).json({ error: 'no pending request' });
      await grantAccess(email);
      console.log(`[AgentAPI] approved ${email}`);
      const after = await pool.query('SELECT access_granted_email_sent FROM users WHERE email = $1', [email]);
      res.json({ approved: email, emailSent: after.rows[0]?.access_granted_email_sent === true });
    } catch (err) {
      console.error('[AgentAPI] approve failed:', err);
      res.status(500).json({ error: 'internal' });
    }
  };

  return { auth, list, approve };
}

export function registerAgentApi(app: express.Express, deps: Deps) {
  const { auth, list, approve } = createAgentHandlers(deps);
  app.get('/api/agent/access-requests', auth, list);
  app.post('/api/agent/access-requests/approve', auth, express.json({ limit: '2kb' }), approve);
}
