/**
 * Runs `work` now and then every `ms`, never two runs at once: a run still busy when the next is due makes that one a
 * no-op. A failed run goes to `onError`; the next runs on schedule. Returns the stop function.
 */
export function pollLoop(work: () => Promise<unknown>, ms: number, onError: (err: unknown) => void): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await work();
    } catch (err) {
      onError(err);
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(run, ms);
  return () => clearInterval(timer);
}
