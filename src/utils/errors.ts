export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  static badRequest(message: string, code = 'BAD_REQUEST', details?: unknown) {
    return new ApiError(400, code, message, details);
  }
  static unauthorized(message = 'Authentication required', code = 'UNAUTHORIZED') {
    return new ApiError(401, code, message);
  }
  static forbidden(message = 'You do not have access to this resource', code = 'FORBIDDEN') {
    return new ApiError(403, code, message);
  }
  static notFound(message = 'Not found', code = 'NOT_FOUND') {
    return new ApiError(404, code, message);
  }
  static conflict(message: string, code = 'CONFLICT', details?: unknown) {
    return new ApiError(409, code, message, details);
  }
  static unprocessable(message: string, code = 'VALIDATION_ERROR', details?: unknown) {
    return new ApiError(422, code, message, details);
  }
  static tooMany(message = 'Too many requests, please try again later', code = 'RATE_LIMITED') {
    return new ApiError(429, code, message);
  }
}

export function assert(condition: unknown, error: ApiError): asserts condition {
  if (!condition) throw error;
}
