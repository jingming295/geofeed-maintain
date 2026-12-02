/*
 * The mark is a 20px metaphor for address space — a /22 split into /23, /24,
 * /25…: one dark, one mid, one light, one accent (DESIGN.md "Components ·
 * Mark"). Fills reference the Ledger tokens, never colour literals.
 */
export function Mark() {
  return (
    <svg viewBox="0 0 20 20" className="size-5 shrink-0" aria-hidden="true">
      <rect
        x="1"
        y="1"
        width="9"
        height="18"
        rx="1.5"
        style={{ fill: "var(--geo-1)" }}
      />
      <rect
        x="11"
        y="1"
        width="8"
        height="8.5"
        rx="1.5"
        style={{ fill: "var(--geo-2)" }}
      />
      <rect
        x="11"
        y="10.5"
        width="3.5"
        height="8.5"
        rx="1"
        style={{ fill: "var(--geo-3)" }}
      />
      <rect
        x="15.5"
        y="10.5"
        width="3.5"
        height="8.5"
        rx="1"
        style={{ fill: "var(--primary)" }}
      />
    </svg>
  );
}
