import { createHmac, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { env } from './env';

export type Role = 'candidate' | 'admin' | 'finance' | 'controller' | 'expert' | 'scanner' | 'department';
export type Claims = { sub: string; role: Role };

const secret = () => env('AUTH_SECRET', 'dev-only-secret');
const mac = (p: string) => createHmac('sha256', secret()).update(p).digest('base64url');

// A small signed token (HMAC-SHA256). A JWT library would only add an algorithm switch we don't want.
export function signToken(c: Claims) {
  const p = Buffer.from(JSON.stringify(c)).toString('base64url');
  return `${p}.${mac(p)}`;
}
export function verifyToken(t: string): Claims | null {
  const [p, s] = t.split('.');
  if (!p || !s) return null;
  const want = Buffer.from(mac(p));
  const got = Buffer.from(s);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return JSON.parse(Buffer.from(p, 'base64url').toString());
}
export const requireRole = (...roles: Role[]): RequestHandler => (req, res, next) => {
  const c = verifyToken((req.header('authorization') ?? '').replace(/^Bearer /, ''));
  if (!c || !roles.includes(c.role)) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  res.locals.user = c;
  next();
};
