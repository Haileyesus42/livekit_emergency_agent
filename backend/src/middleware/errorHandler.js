import { logger } from '../config/logger.js';
import { isProduction } from '../config/env.js';

export class AppError extends Error {
  constructor(message, statusCode = 500, details) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
  }
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  const statusCode = err.statusCode ?? 500;

  logger.error(
    { err, statusCode, path: req.path, method: req.method },
    'Request failed'
  );

  res.status(statusCode).json({
    error: {
      message: statusCode >= 500 && isProduction ? 'Internal server error' : err.message,
      ...(err.details ? { details: err.details } : {}),
    },
  });
}

export function notFoundHandler(req, res) {
  res.status(404).json({ error: { message: `Route not found: ${req.method} ${req.path}` } });
}
