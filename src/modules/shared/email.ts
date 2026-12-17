/*
 * The one rule for an email address, on the server and in the browser: sign-up,
 * the host alerts and the Settings page all take the same addresses. No Node
 * import, so a page can check a field with it before it sends anything.
 */
const address =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/;

/** The address without surrounding spaces and in lower case, or null when it is not one. */
export function emailAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && address.test(email) ? email : null;
}
