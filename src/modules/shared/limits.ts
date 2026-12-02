// Values both the identity and the catalog modules must agree on, kept out of
// either module's domain so neither has to import the other.

/**
 * The longest operator note an administrator MFA reset may carry, per field.
 * Shared by the request parser (which rejects a longer value with 400) and the
 * store (which refuses to write one), so the two can never drift.
 */
export const mfaResetNoteMax = 500;
