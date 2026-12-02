// A filesystem failure is not a database failure, and telling an operator to
// "check connectivity" when the feed volume is full or read-only sends them to the
// wrong place. Node's fs errors always carry a numeric `errno` and a `syscall`
// name, which is what distinguishes them from a pg error (whose `code` is SQLSTATE
// text). Only the errno name is repeated: never a path, never a driver message.

/** The errno name of an fs-shaped failure, or null for anything else. */
function errnoName(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const { code, errno, syscall } = error as {
    code?: unknown;
    errno?: unknown;
    syscall?: unknown;
  };
  if (typeof errno !== "number" || typeof syscall !== "string") return null;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : null;
}

/** A sanitized message for a filesystem failure; null when it is not one. */
export function filesystemErrorMessage(error: unknown): string | null {
  const code = errnoName(error);
  if (!code) return null;
  return `A file could not be read or written (${code}); check the feed storage's permissions, free space and that its volume is mounted.`;
}
