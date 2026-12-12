export interface CoalescedRuns {
  /** Start the task, or join the run already in flight. */
  run: () => Promise<void>;
  /** The run in flight, if any. */
  current: () => Promise<void> | undefined;
}

/**
 * Share one run of a task among the callers that ask while it is in flight;
 * a call after it settles starts a new run. The run is recorded before its
 * cleanup is attached, and promise reactions never run synchronously, so a
 * task that settles without awaiting still clears it instead of being reused
 * forever.
 */
export function coalesceRuns(task: () => Promise<void>): CoalescedRuns {
  let active: Promise<void> | undefined;
  return {
    run: () => {
      if (active) return active;
      const started = task();
      active = started;
      const clear = () => {
        if (active === started) active = undefined;
      };
      started.then(clear, clear);
      return started;
    },
    current: () => active,
  };
}
