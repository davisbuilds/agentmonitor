// WHY: Unlike elapsed time, CPU time does not grow while a busy or sleeping machine keeps the process
// waiting, so a limit on it only catches slow code.
export function cpuMs(work: () => void): number {
  const before = process.cpuUsage();
  work();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}
