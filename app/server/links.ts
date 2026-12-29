// Signed, expiring download and upload links: a full-size file can be fetched with plain curl (or handed to a
// browser) without the long-lived agent token or a session cookie. Signed with the session secret
// under a "dl." or "up." prefix so a link can never pass for a session token or the other way round.
import crypto from 'node:crypto';
import { SESSION_SECRET } from './config';
import type { ID } from '../shared/types';

export const LINK_TTL_SEC = 15 * 60;

function hmac(value: string): string {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('base64url');
}
const sign = (id: ID, exp: number) => hmac(`dl.${id}.${exp}`);

function matches(expRaw: string, sig: string, expected: (exp: number) => string, nowMs: number): boolean {
  const exp = Number(expRaw);
  if (!Number.isInteger(exp) || exp * 1000 < nowMs) return false;
  const want = Buffer.from(expected(exp));
  const given = Buffer.from(sig);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

/** Path for a link to asset `id` that works until `exp` (unix seconds). */
export function signedPath(id: ID, filename: string, nowMs = Date.now()): { path: string; expiresAt: string } {
  const exp = Math.floor(nowMs / 1000) + LINK_TTL_SEC;
  return { path: `/dl/${id}/${exp}/${sign(id, exp)}/${encodeURIComponent(filename)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

export function verifyLink(id: string, expRaw: string, sig: string, nowMs = Date.now()): boolean {
  return matches(expRaw, sig, (exp) => sign(id, exp), nowMs);
}

/** Folder-style path that accepts file uploads until `expiresAt`; the file name goes after the last slash. */
export function signedUploadPath(nowMs = Date.now()): { path: string; expiresAt: string } {
  const exp = Math.floor(nowMs / 1000) + LINK_TTL_SEC;
  return { path: `/up/${exp}/${hmac(`up.${exp}`)}/`, expiresAt: new Date(exp * 1000).toISOString() };
}

export function verifyUploadLink(expRaw: string, sig: string, nowMs = Date.now()): boolean {
  return matches(expRaw, sig, (exp) => hmac(`up.${exp}`), nowMs);
}
