import type { ErrorRequestHandler, RequestHandler } from 'express';
import mongoose from 'mongoose';
import { logger } from '../config/logger';
import { ApiError } from '../utils/errors';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(ApiError.notFound(`Route ${req.method} ${req.path} not found`, 'ROUTE_NOT_FOUND'));
};

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let error: ApiError;

  if (err instanceof ApiError) error = err;
  else if (err instanceof mongoose.Error.CastError) error = ApiError.badRequest(`Invalid ${err.path}`, 'INVALID_ID');
  else if (err instanceof mongoose.Error.ValidationError)
    error = ApiError.unprocessable(
      'Validation failed',
      'VALIDATION_ERROR',
      Object.values(err.errors).map((e) => ({ path: e.path, message: e.message })),
    );
  else if (err?.code === 11000) {
    const field = Object.keys(err.keyPattern ?? err.keyValue ?? {})[0] ?? 'value';
    error = ApiError.conflict(`This ${field} is already in use`, 'DUPLICATE', { field });
  } else if (err?.type === 'entity.parse.failed') error = ApiError.badRequest('Malformed JSON body', 'INVALID_JSON');
  else if (err?.type === 'entity.too.large') error = new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  else {
    logger.error({ err, path: req.path, method: req.method }, 'Unhandled error');
    error = new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
  }

  if (error.status >= 500 && err instanceof ApiError) logger.error({ err }, 'Server error');

  res.status(error.status).json({
    success: false,
    error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) },
  });
};
