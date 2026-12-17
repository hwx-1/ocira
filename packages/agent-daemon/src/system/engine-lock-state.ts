/** Only a definite missing PID can qualify for stale-lock cleanup. Unknown
 * contents and OS access denial are not evidence that another engine stopped. */
export function engineLockState(raw: string, probe: (pid: number) => void = pid => { process.kill(pid, 0); }) {
  const text = raw.trim();
  if (!/^\d{1,10}$/u.test(text)) return "unknown";
  const pid = Number(text);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return "unknown";
  try {
    probe(pid);
    return "occupied";
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "ESRCH" ? "stale" : "unknown";
  }
}
