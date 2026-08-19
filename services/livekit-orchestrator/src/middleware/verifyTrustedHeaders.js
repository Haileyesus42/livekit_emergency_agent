import crypto from 'node:crypto';
import { AppError } from './errorHandler.js';

// Matches backend-main's existing internal trust pattern exactly (see
// aiProxy.ts::getAiProxyAuthHeaders / services/ai-concierge's
// require_verified_node_proxy): the caller has already authenticated the
// end user (JWT) and re-asserts that identity to us via these three
// headers, backed by a shared secret — we don't re-validate a JWT
// ourselves, we trust the caller the same way ai-concierge already does.
export function verifyTrustedHeaders({ secret, authVerifiedHeader = 'x-umojee-auth-verified', userIdHeader = 'x-umojee-user-id', tokenHeader = 'x-internal-event-token' }) {
  return (req, res, next) => {
    const authVerified = req.get(authVerifiedHeader);
    const userId = req.get(userIdHeader);
    const token = req.get(tokenHeader);

    if (!authVerified || !userId) {
      return next(new AppError(`Missing ${authVerifiedHeader}/${userIdHeader} headers`, 401));
    }

    if (!token) {
      return next(new AppError(`Missing ${tokenHeader} header`, 401));
    }

    let tokenValid = false;
    try {
      const expectedBuf = Buffer.from(secret);
      const providedBuf = Buffer.from(token);
      tokenValid = expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
    } catch {
      tokenValid = false;
    }

    if (!tokenValid) {
      return next(new AppError('Invalid internal event token', 401));
    }

    req.trustedUserId = userId;
    req.trustedAuthMode = authVerified;
    next();
  };
}
