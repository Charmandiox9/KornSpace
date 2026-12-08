import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canInviteByEmail,
  daysUntilExpiry,
  isPendingInvitation,
  isShareGrantResult,
  looksLikeEmail,
} from '../.test-dist/features/files/share-invitations.js';

describe('looksLikeEmail', () => {
  it('accepts well-formed addresses and ignores surrounding spaces', () => {
    assert.equal(looksLikeEmail('ana@example.test'), true);
    assert.equal(looksLikeEmail('  ana.perez+tag@sub.example.cl '), true);
  });

  it('rejects usernames, malformed addresses and oversized values', () => {
    for (const value of ['', 'ana', '@ana', 'ana@', 'ana@example', 'a b@example.test', 'ana@@example.test', 'ana@example..test', `${'x'.repeat(250)}@e.cl`]) {
      assert.equal(looksLikeEmail(value), false, value);
    }
  });
});

describe('canInviteByEmail', () => {
  it('offers an invitation only when the lookup found nobody and the text is an email', () => {
    assert.equal(canInviteByEmail('ana@example.test', 'missing'), true);
    assert.equal(canInviteByEmail('@ana', 'missing'), false);
    assert.equal(canInviteByEmail('ana@example.test', 'ready'), false);
    assert.equal(canInviteByEmail('ana@example.test', 'loading'), false);
    assert.equal(canInviteByEmail('ana@example.test', 'error'), false);
  });
});

describe('API response guards', () => {
  const invitation = { id: 'i1', email: 'ana@example.test', role: 'READER', createdAt: '2026-11-11T00:00:00.000Z', expiresAt: '2026-12-11T00:00:00.000Z' };

  it('validates pending invitations', () => {
    assert.equal(isPendingInvitation(invitation), true);
    assert.equal(isPendingInvitation({ ...invitation, role: 'OWNER' }), false);
    assert.equal(isPendingInvitation({ ...invitation, expiresAt: 5 }), false);
    assert.equal(isPendingInvitation(null), false);
  });

  it('validates grant results', () => {
    assert.equal(isShareGrantResult({ status: 'INVITED', role: 'EDITOR', userId: null }), true);
    assert.equal(isShareGrantResult({ status: 'GRANTED', role: 'READER' }), true);
    assert.equal(isShareGrantResult({ status: 'PENDING', role: 'READER' }), false);
    assert.equal(isShareGrantResult('GRANTED'), false);
  });
});

describe('daysUntilExpiry', () => {
  const now = Date.parse('2026-11-11T12:00:00.000Z');
  it('rounds partial days up and never goes below zero', () => {
    assert.equal(daysUntilExpiry('2026-12-11T12:00:00.000Z', now), 30);
    assert.equal(daysUntilExpiry('2026-11-12T00:00:00.000Z', now), 1);
    assert.equal(daysUntilExpiry('2026-11-01T00:00:00.000Z', now), 0);
    assert.equal(daysUntilExpiry('not a date', now), 0);
  });
});
