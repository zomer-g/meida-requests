// Personal API tokens, managed by each user for themselves (#/tokens). The token is shown once, when
// it is created; only its hash is stored. How a token signs a request in is in auth.js.

import { randomBytes } from 'node:crypto';
import express from 'express';
import { requireBrowser, hashToken, TOKEN_PREFIX } from './auth.js';
import { insertToken, listTokens, deleteToken, audit } from './db.js';

export const MAX_TOKENS = 10;
export const LIFETIMES = [30, 90, 180, 365]; // days

export const tokens = express.Router(); // mounted after requireUser
tokens.use(requireBrowser);
tokens.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error('[tokens]', req.method, e.message);
  res.status(500).json({ error: 'שגיאה פנימית' });
});

tokens.get('/', wrap(async (req, res) => {
  res.json({ tokens: await listTokens(req.user.email), lifetimes: LIFETIMES, max: MAX_TOKENS });
}));

tokens.post('/', wrap(async (req, res) => {
  const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const days = Number(req.body?.days);
  if (!name) return res.status(400).json({ error: 'יש לתת שם לטוקן' });
  if (!LIFETIMES.includes(days)) return res.status(400).json({ error: 'יש לבחור תוקף מהרשימה' });
  const active = (await listTokens(req.user.email)).filter((t) => new Date(t.expires_at) > new Date());
  if (active.length >= MAX_TOKENS) return res.status(400).json({ error: `אפשר להחזיק עד ${MAX_TOKENS} טוקנים בתוקף. בטלו טוקן שאינו בשימוש ונסו שוב.` });
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const saved = await insertToken({ email: req.user.email, name, hash: hashToken(token), expiresAt: new Date(Date.now() + days * 86400000) });
  await audit({ email: req.user.email, action: 'token_create', target: name, changes: { days: { label: 'תוקף בימים', from: null, to: days } } });
  res.status(201).json({ token, info: saved });
}));

tokens.delete('/:id', wrap(async (req, res) => {
  const id = /^\d{1,15}$/.test(req.params.id) ? Number(req.params.id) : null;
  const gone = id && await deleteToken(req.user.email, id);
  if (!gone) return res.status(404).json({ error: 'הטוקן לא נמצא' });
  await audit({ email: req.user.email, action: 'token_revoke', target: gone.name });
  res.json({ ok: true });
}));
