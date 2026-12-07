import { UniqueConstraintError } from "../../lib/errors.js";

/**
 * `.catch` handler that turns a repository's UniqueConstraintError into the given business error
 * (usually a 409) and rethrows anything else unchanged.
 */
export const onUniqueViolation =
  (toError: () => Error) =>
  (err: unknown): never => {
    if (err instanceof UniqueConstraintError) throw toError();
    throw err;
  };
