import CryptoJS from 'crypto-js';

export type SignedHeaders = Record<string, string>;

/**
 * Mirrors backend/src/middleware/verifyHmac.js exactly: signs
 * `${timestamp}.${rawBody}` (not the body alone) so a captured request
 * can't be replayed indefinitely outside the backend's tolerance window.
 * `rawBody` must be the *exact* string that will be sent as the request
 * body — sign after JSON.stringify, never re-derive it from the object.
 */
export function signRequestBody(secret: string, rawBody: string): SignedHeaders {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = CryptoJS.HmacSHA256(`${timestamp}.${rawBody}`, secret).toString(CryptoJS.enc.Hex);

  return {
    'x-umojee-timestamp': timestamp,
    'x-umojee-signature': `sha256=${signature}`,
    'content-type': 'application/json',
  };
}
