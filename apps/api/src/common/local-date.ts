/** Operating time zone: Barbados (AST, UTC-4, no DST). */
export const OPS_TZ = 'America/Barbados';

/** Calendar date (YYYY-MM-DD) in Barbados for the given instant (default: now). */
export function barbadosDate(at: Date = new Date()): string {
  return at.toLocaleDateString('en-CA', { timeZone: OPS_TZ });
}

/** Barbados date `days` before/after the given YYYY-MM-DD date. */
export function shiftDate(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
