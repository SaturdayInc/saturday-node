import { createHmac, randomBytes } from 'crypto';
import {
  constructWebhookEvent, verifyWebhookSignature, WebhookSignatureError,
  WEBHOOK_SIGNATURE_HEADER, DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
} from '../src';

// The scheme in https://docs.saturday.fit/guides/webhooks, computed with Node's own crypto.
const secret = randomBytes(32).toString('hex');
const now = 1_765_000_000;
const body = JSON.stringify({ id: 'evt_1', type: 'athlete.created', created_at: now, data: { id: 'ath_1', name: 'Zoë 🏃' } });
const sign = (payload: string | Buffer, t: number, key = secret) =>
  createHmac('sha256', key).update(`${t}.`).update(payload).digest('hex');
const header = (t = now, sig = sign(body, t)) => `t=${t},v1=${sig}`;

it('exports the header name and the 5-minute window', () => {
  expect(WEBHOOK_SIGNATURE_HEADER).toBe('X-Saturday-Signature');
  expect(DEFAULT_WEBHOOK_TOLERANCE_SECONDS).toBe(300);
});

it('accepts a delivery signed with the secret, as a string or as raw bytes', () => {
  expect(() => verifyWebhookSignature(body, header(), secret, { now })).not.toThrow();
  expect(() => verifyWebhookSignature(Buffer.from(body), header(), secret, { now })).not.toThrow();
  expect(constructWebhookEvent(Buffer.from(body), header(), secret, { now })).toEqual(JSON.parse(body));
});

it('matches Node crypto on bodies of every padding length, including multi-block ones', () => {
  for (let n = 0; n < 300; n += 7) {
    const payload = 'x'.repeat(n);
    expect(() => verifyWebhookSignature(payload, `t=${now},v1=${sign(payload, now)}`, secret, { now })).not.toThrow();
  }
  const longKey = 'k'.repeat(100);
  expect(() => verifyWebhookSignature(body, `t=${now},v1=${sign(body, now, longKey)}`, longKey, { now })).not.toThrow();
});

it('accepts any of several v1 signatures and an upper-case digest', () => {
  expect(() => verifyWebhookSignature(body, `t=${now},v1=${'0'.repeat(64)},v1=${sign(body, now)}`, secret, { now })).not.toThrow();
  expect(() => verifyWebhookSignature(body, header(now, sign(body, now).toUpperCase()), secret, { now })).not.toThrow();
});

it.each([
  ['a missing header', undefined, /Missing/],
  ['an empty header', '', /Missing/],
  ['a header with no v1', `t=${now}`, /Malformed/],
  ['a header with no t', `v1=${sign(body, now)}`, /Malformed/],
  ['a wrong signature', `t=${now},v1=${'a'.repeat(64)}`, /does not match/],
  ['a signature from another secret', header(now, sign(body, now, 'other')), /does not match/],
  ['a stale timestamp', header(now - 301), /tolerance/],
  ['a future timestamp', header(now + 301), /tolerance/],
])('refuses %s', (_name, value, message) => {
  expect(() => verifyWebhookSignature(body, value, secret, { now })).toThrow(WebhookSignatureError);
  expect(() => verifyWebhookSignature(body, value, secret, { now })).toThrow(message);
});

it('refuses a body that was parsed and re-serialized', () => {
  const reserialized = JSON.stringify(JSON.parse(body), null, 2);
  expect(() => verifyWebhookSignature(reserialized, header(), secret, { now })).toThrow(/does not match/);
  expect(() => verifyWebhookSignature(JSON.parse(body), header(), secret, { now })).toThrow(TypeError);
});

it('takes a wider tolerance, or none at 0', () => {
  expect(() => verifyWebhookSignature(body, header(now - 600), secret, { now, toleranceSeconds: 900 })).not.toThrow();
  expect(() => verifyWebhookSignature(body, header(now - 86400), secret, { now, toleranceSeconds: 0 })).not.toThrow();
});
