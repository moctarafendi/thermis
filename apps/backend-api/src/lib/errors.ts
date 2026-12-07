import type { ZodError } from "zod";

export type ErrorCode =
  | "BAD_REQUEST"
  | "VALIDATION_FAILED"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "CSRF_FAILED"
  | "NOT_FOUND"
  | "CONFLICT"
  | "VERSION_CONFLICT"
  | "RATE_LIMITED"
  | "UPSTREAM_ERROR"
  | "HYDRA_UNAVAILABLE"
  | "INTERNAL";

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: { path: string; message: string }[],
  ) {
    super(message);
    this.name = "AppError";
  }

  static badRequest(message: string, details?: { path: string; message: string }[]) {
    return new AppError(400, "BAD_REQUEST", message, details);
  }
  static validation(details: { path: string; message: string }[]) {
    return new AppError(422, "VALIDATION_FAILED", "Request validation failed", details);
  }
  static fromZod(err: ZodError) {
    return AppError.validation(err.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  }
  static notFound(what: string) {
    return new AppError(404, "NOT_FOUND", `${what} not found`);
  }
  static conflict(message: string) {
    return new AppError(409, "CONFLICT", message);
  }
  static versionConflict() {
    return new AppError(409, "VERSION_CONFLICT", "This record was changed by someone else. Reload and try again.");
  }
  static forbidden(message = "You do not have permission to perform this action") {
    return new AppError(403, "FORBIDDEN", message);
  }
  static unauthenticated() {
    return new AppError(401, "UNAUTHENTICATED", "Authentication required");
  }
  static upstream(message: string) {
    return new AppError(502, "UPSTREAM_ERROR", message);
  }
}

/**
 * Thrown by repositories when a write violates a unique constraint, so use cases can turn it
 * into a meaningful conflict without knowing the database driver.
 */
export class UniqueConstraintError extends Error {
  constructor(cause: unknown) {
    super("Unique constraint violated", { cause });
    this.name = "UniqueConstraintError";
  }
}
