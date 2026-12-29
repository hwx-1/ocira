/** Keep local calendar days separate from clock time. Noon survives daylight saving changes. */
const pad = (n: number) => String(n).padStart(2, "0");

export function calendarDay(date: Date) {
  return [String(date.getFullYear()).padStart(4, "0"), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
}

export function moveDay(date: Date, offset: number) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset, 12);
}

export function moveMonth(date: Date, offset: number) {
  const first = new Date(date.getFullYear(), date.getMonth() + offset, 1, 12);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0, 12).getDate();
  return moveDay(first, Math.min(date.getDate(), last) - 1);
}

export function calendarGrid(date: Date) {
  const first = new Date(date.getFullYear(), date.getMonth(), 1, 12);
  const offset = (first.getDay() + 6) % 7;
  return Array.from({ length: 42 }, (_, i) => moveDay(first, i - offset));
}

export function localMinute(day: string, hour: string, minute: string) {
  if (!/^\d{1,2}$/.test(hour) || !/^\d{1,2}$/.test(minute)) return null;
  if (Number(hour) > 23 || Number(minute) > 59) return null;
  const local = day + "T" + pad(Number(hour)) + ":" + pad(Number(minute));
  const date = new Date(local);
  // Spring-forward gaps and out-of-range days must not silently roll into another hour or month.
  if (calendarDay(date) !== day || date.getHours() !== Number(hour) || date.getMinutes() !== Number(minute)) return null;
  return local;
}
