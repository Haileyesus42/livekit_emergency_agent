import crypto from 'node:crypto';
import { AppError } from './errorHandler.js';

const DEFAULT_TOLERANCE_SECONDS = 300; // 5 minutes — bounds replay window

// Signs `${timestamp}.${rawBody}` rather than the body alone, so a captured
// request can't be replayed indefinitely with a stale-but-valid signature.
export function verifyHmacSignature({
  secret,
  signatureHeader = 'x-umojee-signature',
  timestampHeader = 'x-umojee-timestamp',
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
}) {
  return (req, res, next) => {
    const signature = req.get(signatureHeader);
    const timestamp = req.get(timestampHeader);

    if (!signature || !timestamp) {
      return next(new AppError('Missing signature headers', 401));
    }

    const timestampSeconds = Number(timestamp);
    if (!Number.isFinite(timestampSeconds)) {
      return next(new AppError('Invalid timestamp header', 401));
    }

    const ageSeconds = Math.abs(Date.now() / 1000 - timestampSeconds);
    if (ageSeconds > toleranceSeconds) {
      return next(new AppError('Signature timestamp outside tolerance window', 401));
    }

    if (!req.rawBody) {
      return next(new AppError('Raw body unavailable for signature verification', 500));
    }

    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.`)
      .update(req.rawBody)
      .digest('hex');

    const provided = signature.replace(/^sha256=/, '');

    let signatureValid = false;
    try {
      const expectedBuf = Buffer.from(expected, 'hex');
      const providedBuf = Buffer.from(provided, 'hex');
      signatureValid =
        expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
    } catch {
      signatureValid = false;
    }

    if (!signatureValid) {
      return next(new AppError('Invalid signature', 401));
    }

    next();
  };
}
