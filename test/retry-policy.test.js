const test = require('node:test');
const assert = require('node:assert/strict');
const { DispatchWorker, isRetryableJob, isNonRetryableProviderError, formatMessage } = require('../index');

test('permanent failures survive fresh worker instances and temporary failures retry', async () => {
  let storedError = null;
  const worker = new DispatchWorker();
  worker.http = { post: async (url, data) => { storedError = data.error; } };
  const error = new Error('cannot_send_to_self');
  error.response = { status: 400 };
  await worker.updateJobStatus(1, 'failed', error);
  assert.match(storedError, /^\[permanent\] /);
  const fresh = new DispatchWorker();
  fresh.http = { get: async () => ({ data: { data: [
    { id: 1, status: 'failed', error: storedError },
    { id: 2, status: 'failed', error: 'Provider HTTP 429: rate limited' },
    { id: 3, status: 'failed', error: 'Provider HTTP 503: unavailable' },
    { id: 4, status: 'failed', error: 'timeout' },
    { id: 5, status: 'pending', error: storedError }
  ] } }) };
  assert.deepEqual((await fresh.getPendingJobs()).map(job => job.id), [2, 3, 4, 5]);
});

test('legacy HTTP errors are classified while unknown failures remain retryable', () => {
  for (const status of [400, 401, 403, 404, 422]) {
    assert.equal(isRetryableJob({ status: 'failed', error: `Provider HTTP ${status}: rejected` }), false);
  }
  for (const error of [null, '', 'network reset', 'Provider HTTP 408: timeout', 'Provider HTTP 500: unavailable']) {
    assert.equal(isRetryableJob({ status: 'failed', error }), true);
  }
  assert.throws(() => formatMessage('<amount>'), error => isNonRetryableProviderError(error));
});

test('permanent errors stop in-cycle attempts; temporary failures retry', async () => {
  const worker = new DispatchWorker();
  worker.maxAttempts = 2;
  let calls = 0;
  const job = { message: 'Hello' };
  worker.submitNotification = async () => {
    calls++;
    const error = new Error('rejected');
    error.response = { status: 400, data: { error: 'cannot_send_to_self' } };
    throw error;
  };
  await assert.rejects(worker.sendWithRetry(job));
  assert.equal(calls, 1);
  calls = 0;
  worker.submitNotification = async () => {
    calls++;
    if (calls === 1) throw new Error('timeout');
    return { status: 200, data: { message: { id: 'test' } } };
  };
  await worker.sendWithRetry(job);
  assert.equal(calls, 2);
});

