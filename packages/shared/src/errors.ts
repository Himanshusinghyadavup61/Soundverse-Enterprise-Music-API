export type ApiErrorType =
  | 'authentication_error'
  | 'authorization_error'
  | 'invalid_request_error'
  | 'rate_limit_error'
  | 'billing_error'
  | 'idempotency_error'
  | 'not_found_error'
  | 'provider_error'
  | 'internal_error';

export interface ApiErrorBody {
  error: {
    type: ApiErrorType;
    code: string;
    message: string;
    request_id: string;
  };
}

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly type: ApiErrorType;
  public readonly code: string;
  public readonly headers?: Record<string, string>;

  constructor(params: {
    statusCode: number;
    type: ApiErrorType;
    code: string;
    message: string;
    headers?: Record<string, string>;
  }) {
    super(params.message);
    this.name = 'AppError';
    this.statusCode = params.statusCode;
    this.type = params.type;
    this.code = params.code;
    this.headers = params.headers;
  }

  toBody(requestId: string): ApiErrorBody {
    return {
      error: {
        type: this.type,
        code: this.code,
        message: this.message,
        request_id: requestId,
      },
    };
  }
}
