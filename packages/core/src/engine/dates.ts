// Calendar dates for the engine.

/** The local calendar date of a Unix time, `YYYY-MM-DD`, in the host's time zone. */
export function localDate(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
