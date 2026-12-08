import type { PendingInvitation, ShareGrantResult } from '../../types';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/u;
const MAX_EMAIL_LENGTH = 254;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Mirrors the backend rule: only a well-formed email can receive an invitation; `@name` is always a username. */
export function looksLikeEmail(identifier: string): boolean {
  const value = identifier.trim();
  return value.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(value);
}

/** An unknown recipient can still be invited when what was typed is an email address. */
export function canInviteByEmail(identifier: string, lookup: 'idle' | 'loading' | 'missing' | 'error' | 'ready'): boolean {
  return lookup === 'missing' && looksLikeEmail(identifier);
}

export function isPendingInvitation(value: unknown): value is PendingInvitation {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string' && typeof row.email === 'string'
    && (row.role === 'READER' || row.role === 'EDITOR')
    && typeof row.createdAt === 'string' && typeof row.expiresAt === 'string';
}

export function isShareGrantResult(value: unknown): value is ShareGrantResult {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return (row.status === 'GRANTED' || row.status === 'INVITED') && (row.role === 'READER' || row.role === 'EDITOR');
}

/** Whole days left before an invitation expires, never negative. */
export function daysUntilExpiry(expiresAt: string, now: number = Date.now()): number {
  const expiry = Date.parse(expiresAt);
  if (Number.isNaN(expiry)) return 0;
  return Math.max(Math.ceil((expiry - now) / DAY_MS), 0);
}
