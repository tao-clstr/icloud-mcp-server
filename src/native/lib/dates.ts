// Date conversions. Apple epoch = 2001-01-01T00:00:00Z. Several Apple databases store seconds
// (Notes, Photos, Reminders) or nanoseconds (Messages, newer macOS) since that epoch.
export const APPLE_EPOCH_UNIX_SECONDS = 978307200;

export function appleSecondsToUnixMs(seconds: number): number {
  return (seconds + APPLE_EPOCH_UNIX_SECONDS) * 1000;
}
export function unixMsToAppleSeconds(ms: number): number {
  return ms / 1000 - APPLE_EPOCH_UNIX_SECONDS;
}
/** Messages stores nanoseconds on modern macOS and seconds on old ones; detect by magnitude. */
export function appleAutoToUnixMs(value: number): number {
  return Math.abs(value) > 1e11 ? appleSecondsToUnixMs(value / 1e9) : appleSecondsToUnixMs(value);
}
export function appleSecondsToIso(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return null;
  return new Date(appleSecondsToUnixMs(seconds)).toISOString();
}
export function appleAutoToIso(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value === 0) return null;
  return new Date(appleAutoToUnixMs(value)).toISOString();
}
export function unixSecondsToIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}
/** Parse an ISO 8601 date or date-time. Throws a clear error on garbage. */
export function parseIso(input: string): Date {
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid ISO 8601 date: "${input}"`);
  return d;
}
export function isoToAppleSeconds(input: string): number {
  return unixMsToAppleSeconds(parseIso(input).getTime());
}
