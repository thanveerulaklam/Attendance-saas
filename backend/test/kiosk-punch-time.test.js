const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveKioskPunchTime } = require('../src/services/kioskPunchService');

const now = new Date('2026-12-01T09:00:00.000Z');

test('resolveKioskPunchTime uses the server clock when the tablet omits a time', () => {
  assert.equal(resolveKioskPunchTime(undefined, now).toISOString(), now.toISOString());
  assert.equal(resolveKioskPunchTime('', now).toISOString(), now.toISOString());
});

test('resolveKioskPunchTime keeps the tablet time of an offline punch', () => {
  const seenAt = '2026-12-01T03:35:00.000Z';
  assert.equal(resolveKioskPunchTime(seenAt, now).toISOString(), seenAt);
});

test('resolveKioskPunchTime rejects a time that is not a timestamp', () => {
  assert.throws(() => resolveKioskPunchTime('not-a-time', now), (err) => err.code === 'INVALID_PUNCH_TIME');
});

test('resolveKioskPunchTime rejects a time more than 2 minutes ahead', () => {
  const ahead = new Date(now.getTime() + 3 * 60 * 1000).toISOString();
  assert.throws(() => resolveKioskPunchTime(ahead, now), (err) => err.code === 'INVALID_PUNCH_TIME');
});

test('resolveKioskPunchTime rejects a time older than 7 days', () => {
  const old = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000).toISOString();
  assert.throws(() => resolveKioskPunchTime(old, now), (err) => err.code === 'INVALID_PUNCH_TIME');
});
