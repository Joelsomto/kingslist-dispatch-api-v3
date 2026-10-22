const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildKingsChatPayload,
  formatMessage,
  isNonRetryableProviderError,
  isProviderSuccess
} = require('../index');

test('builds the documented text-message payload without user refresh tokens', () => {
  const payload = buildKingsChatPayload({ kc_id: 'recipient-profile-id', sender_kc_id: '53919ef273312e7376d64900' }, 'Hello there');

  assert.deepEqual(payload, {
    sender_id: '53919ef273312e7376d64900',
    recipient_id: 'recipient-profile-id',
    message: { body: { text: { body: 'Hello there' } } }
  });
  assert.equal('refreshToken' in payload, false);
});

test('uses each campaign owner instead of the developer project profile', () => {
  const first = buildKingsChatPayload({ user_id: 7, kc_id: 'recipient', sender_kc_id: '53919ef273312e7376d64900' }, 'Hello');
  const second = buildKingsChatPayload({ user_id: 201, kc_id: 'recipient', sender_kc_id: '582c403df916b94bac8764e9' }, 'Hello');
  assert.notEqual(first.sender_id, second.sender_id);
  assert.throws(() => buildKingsChatPayload({ user_id: 7, kc_id: 'recipient' }, 'Hello'), /Missing sender_kc_id/);
  assert.throws(() => buildKingsChatPayload({ user_id: 7, kc_id: 'recipient', sender_kc_id: '7' }, 'Hello'), /Missing sender_kc_id/);
});

test('requires a KingsChat profile id and visible message text', () => {
  assert.throws(() => buildKingsChatPayload({}, 'Hello'), /Missing kc_id/);
  assert.throws(() => buildKingsChatPayload({ kc_id: 'profile-id' }, '  '), /visible text/);
});

test('formats existing per-recipient message placeholders and HTML entities', () => {
  assert.equal(
    formatMessage('Hello <fullname> (@<kc_username>) &amp; welcome', 'Ada Example', 'ada'),
    'Hello Ada Example (@ada) & welcome'
  );
});

test('rejects unresolved pledge amount placeholders', () => {
  assert.throws(() => formatMessage('Pledge <amount>', 'Ada', 'ada'), /Unresolved pledge amount tag/);
});

test('requires KingsChat success status and a returned message ID', () => {
  assert.equal(isProviderSuccess({ status: 200, data: { status: 'ok', message: { id: 'msg-123' } } }), true);
  assert.equal(isProviderSuccess({ status: 200, data: { status: 'ok' } }), false);
  assert.equal(isProviderSuccess({ status: 200, data: { success: true } }), false);
  assert.equal(isProviderSuccess({ status: 403, data: { error: 'recipient_not_authorized' } }), false);
});

test('does not retry permanent provider errors but retries throttling and server errors', () => {
  assert.equal(isNonRetryableProviderError({ response: { status: 403 } }), true);
  assert.equal(isNonRetryableProviderError({ response: { status: 422 } }), true);
  assert.equal(isNonRetryableProviderError({ response: { status: 429 } }), false);
  assert.equal(isNonRetryableProviderError({ response: { status: 503 } }), false);
  assert.equal(isNonRetryableProviderError(new Error('timeout')), false);
});
