/**
 * Runs `work` now and then every `ms`, never two runs at once: a run still busy when the next is due makes that one a
 * no-op. A failed run goes to `onError`; the next runs on schedule. Returns the stop function, which waits for the run in
 * progress.
 */
export function pollLoop(work: () => Promise<unknown>, ms: number, onError: (err: unknown) => void): () => Promise<void> {
  let running: Promise<void> | undefined;
  const run = () => {
    running ??= work()
      .then(() => undefined, onError)
      .finally(() => (running = undefined));
  };
  run();
  const timer = setInterval(run, ms);
  return async () => {
    clearInterval(timer);
    await running;
  };
}
