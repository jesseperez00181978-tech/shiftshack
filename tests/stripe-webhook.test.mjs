import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { verifyStripeSignature, readRawBody } from '../lib/stripe-webhook.mjs';

const secret = 'whsec_local_test_value_not_a_real_key';
const now = 1700000000;
const body = Buffer.from('{"id":"evt_test111","object":"event","type":"invoice.paid","livemode":false}', 'utf8');
const sign = (payload, t=now) => {
  const hmac = createHmac('sha256', secret).update(Buffer.concat([Buffer.from(t + '.'), payload])).digest('hex');
  return 't=' + t + ',v1=' + hmac;
};

test('valid Stripe v1 HMAC authenticates unmodified raw bytes', () => {
  assert.equal(verifyStripeSignature(body, sign(body), secret, now), true);
  assert.equal(verifyStripeSignature(body, 't=' + now + ',v1=deadbeef,v1=' + sign(body).split('v1=')[1], secret, now), true);
});

test('tampered, expired, missing or malformed signatures are rejected', () => {
  assert.equal(verifyStripeSignature(Buffer.concat([body, Buffer.from(' ')]), sign(body), secret, now), false);
  assert.equal(verifyStripeSignature(body, sign(body, now - 301), secret, now), false);
  assert.equal(verifyStripeSignature(body, sign(body, now + 301), secret, now), false);
  assert.equal(verifyStripeSignature(body, 't=' + now + ',v1=abc', secret, now), false);
  assert.equal(verifyStripeSignature(body, 't=' + now, secret, now), false);
  assert.equal(verifyStripeSignature(body, sign(body), 'whsec_different', now), false);
  assert.equal(verifyStripeSignature(body, sign(body), secret, now + 300), true);
});

test('rejects oversized signed payloads before computing HMAC', () => {
  const huge = Buffer.alloc(128 * 1024 + 1, 'a');
  assert.equal(verifyStripeSignature(huge, sign(huge), secret, now), false);
  assert.equal(verifyStripeSignature(Buffer.alloc(0), sign(body), secret, now), false);
});

test('raw body reader preserves exact byte order and enforces size limit', async () => {
  assert.deepEqual(await readRawBody(Readable.from([body.subarray(0, 12), body.subarray(12)])), body);
  await assert.rejects(() => readRawBody(Readable.from([Buffer.alloc(65), Buffer.alloc(65)]), 128), /payload_too_large/);
});

test('webhook handler stays in sandbox and fails closed until durable reconciliation', () => {
  const source = readFileSync(new URL('../api/stripe-webhook.mjs', import.meta.url), 'utf8');
  assert.match(source, /bodyParser: false/);
  assert.match(source, /VERCEL_ENV !== 'preview'/);
  assert.match(source, /sk_test_/);
  assert.match(source, /verifyStripeSignature\(body,/);
  assert.match(source, /'Payment reconciliation not enabled'/);
  assert.doesNotMatch(source, /res\.status\(200\)/);
});
