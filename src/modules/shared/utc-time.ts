/*
 * How the application writes a moment it keeps for good: the day and the
 * minute, in UTC, like every time it shows. Shared by the pages and by the mail
 * the server sends, so both write the same one the same way.
 */
const day = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  day: "numeric",
  month: "short",
  year: "numeric",
});
const minute = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** "2 Dec 2026 09:41"; the caller adds its own "UTC". */
export const utcMinute = (at: Date): string =>
  `${day.format(at)} ${minute.format(at)}`;
