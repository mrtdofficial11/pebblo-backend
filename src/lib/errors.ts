/** Errors the API returns on purpose. Anything else becomes a 500 with no details. */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, "bad_request", message, details);
export const unauthorized = (message = "Please log in to continue.") => new AppError(401, "unauthorized", message);
export const forbidden = (message = "You do not have access to this.") => new AppError(403, "forbidden", message);
export const notFound = (what = "That") => new AppError(404, "not_found", `${what} was not found.`);
export const conflict = (message: string) => new AppError(409, "conflict", message);
export const limitReached = (message: string) => new AppError(402, "limit_reached", message);
export const tooMany = (message = "Too many attempts. Please wait a minute and try again.") => new AppError(429, "too_many_requests", message);
