export class BugfenderApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown, readonly insufficientScope = false) {
    super(message);
    this.status = status;
    this.body = body;
  }
}
