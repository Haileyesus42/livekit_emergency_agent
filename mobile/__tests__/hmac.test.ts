import crypto from 'node:crypto';
import { signRequestBody } from '../src/lib/hmac';

// The critical property: this must produce a signature the backend's
// verifyHmacSignature middleware (backend/src/middleware/verifyHmac.js)
// actually accepts. Reimplements that verification here (Node's built-in
// crypto, not crypto-js) as an independent check, rather than just
// confirming our own signer is internally consistent with itself.
function verifyLikeBackend(secret: string, rawBody: string, headers: Record<string, string>): boolean {
  const timestamp = headers['x-umojee-timestamp'];
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const provided = headers['x-umojee-signature'].replace(/^sha256=/, '');
  return expected === provided;
}

describe('signRequestBody', () => {
  it('produces a signature the backend would accept', () => {
    const secret = 'dev-only-secret-1234567890abcdef';
    const rawBody = JSON.stringify({ userId: '11111111-1111-1111-1111-111111111111', triggerSource: 'button' });

    const headers = signRequestBody(secret, rawBody);

    expect(verifyLikeBackend(secret, rawBody, headers)).toBe(true);
  });

  it('produces a different signature for a different body', () => {
    const secret = 'dev-only-secret-1234567890abcdef';
    const headersA = signRequestBody(secret, JSON.stringify({ a: 1 }));
    const headersB = signRequestBody(secret, JSON.stringify({ a: 2 }));

    expect(headersA['x-umojee-signature']).not.toBe(headersB['x-umojee-signature']);
  });

  it('produces a different signature for a different secret', () => {
    const rawBody = JSON.stringify({ a: 1 });
    const headersA = signRequestBody('secret-one-1234567890abcdef', rawBody);
    const headersB = signRequestBody('secret-two-1234567890abcdef', rawBody);

    expect(headersA['x-umojee-signature']).not.toBe(headersB['x-umojee-signature']);
  });

  it('rejects if the body is tampered with after signing', () => {
    const secret = 'dev-only-secret-1234567890abcdef';
    const rawBody = JSON.stringify({ amount: 1 });
    const headers = signRequestBody(secret, rawBody);

    const tamperedBody = JSON.stringify({ amount: 999999 });

    expect(verifyLikeBackend(secret, tamperedBody, headers)).toBe(false);
  });

  it('includes a timestamp header close to now', () => {
    const headers = signRequestBody('some-secret-1234567890abcdef', '{}');
    const timestamp = Number(headers['x-umojee-timestamp']);
    const nowSeconds = Math.floor(Date.now() / 1000);

    expect(Math.abs(nowSeconds - timestamp)).toBeLessThan(5);
  });
});
