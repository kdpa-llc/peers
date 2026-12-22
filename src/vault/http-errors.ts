/** Shared request failures for vault services. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export class NotFound extends HttpError { constructor(m: string) { super(404, m); } }
export class Conflict extends HttpError { constructor(m: string) { super(409, m); } }
export class BadRequest extends HttpError { constructor(m: string) { super(400, m); } }
export class Forbidden extends HttpError { constructor(m: string) { super(403, m); } }
