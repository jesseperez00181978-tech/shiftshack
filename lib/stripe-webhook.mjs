import { createHmac, timingSafeEqual } from 'node:crypto';

// Snapshot-event signature verifier. The raw UTF-8 body must be passed unchanged.
// Only Stripe-Signature's t= and v1= fields are trusted. Other debug fields
// are unsigned and must not affect authentication.
export function verifyStripeSignature(body, signatureHeader, endpointSecret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!Buffer.isBuffer(body) || body.length === 0 || body.length > 128 * 1024) return false;
  if (typeof signatureHeader !== 'string' || typeof endpointSecret !== 'string' || !endpointSecret.startsWith('whsec_')) return false;
  const pairs = signatureHeader.split(',').map(s => s.trim().split('='));
  const timestamp = pairs.find(parts => parts.length === 2 && parts[0] === 't')?.[1];
  if (!timestamp || !/^\d{10,13}$/.test(timestamp)) return false;
  const time = Number(timestamp);
  if (!Number.isSafeInteger(time) || Math.abs(nowSeconds - time) > 300) return false;
  const signatures = pairs.filter(parts => parts.length === 2 && parts[0] === 'v1').map(parts => parts[1]);
  if (!signatures.length) return false;
  const signedPayload = Buffer.concat([Buffer.from(timestamp + '.', 'utf8'), body]);
  const expected = createHmac('sha256', endpointSecret).update(signedPayload).digest();
  return signatures.some(sig => {
    if (!/^[a-fA-F0-9]{64}$/.test(sig)) return false;
    const got = Buffer.from(sig, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

export async function readRawBody(stream, maxBytes = 128 * 1024) {
  const parts = [];
  let total = 0;
  for await (const chunk of stream) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += data.length;
    if (total > maxBytes) throw new Error('payload_too_large');
    parts.push(data);
  }
  return Buffer.concat(parts);
}
