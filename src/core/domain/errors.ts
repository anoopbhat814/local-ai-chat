export class AppError extends Error {
  constructor(public message: string, public statusCode: number = 500) {
    super(message);
    this.name = this.constructor.name;
    Error.captureStackTrace(this, this.constructor);
  }
}

export class ProviderNotFoundError extends AppError {
  constructor(model: string) {
    super(`No registered responder found for model: ${model}`, 404);
  }
}

export class QueueTimeoutError extends AppError {
  constructor() {
    super('The request queue timed out due to high concurrency load. Please try again later.', 429);
  }
}

export class SystemCollapseError extends AppError {
  constructor(providerId: string, details?: string) {
    super(`🚨 System Collapse: All custom automation layers failed to retrieve data for provider '${providerId}'.${details ? ` Details: ${details}` : ''}`, 502);
  }
}
