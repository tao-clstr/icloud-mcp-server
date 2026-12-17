// Mail.app fails (AppleEvent error -10000, sometimes a crash) when it receives overlapping scripting requests.
// Every write goes through ONE process-wide FIFO queue, with a short pause between jobs.
import { AsyncLocalStorage } from "node:async_hooks";

export interface ScriptTrace { language: "AppleScript"; script: string; args: string[]; dryRun: boolean }

class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();
  /** Number of jobs waiting or running (for tests). */
  pending = 0;

  run<T>(job: () => Promise<T>, gapMs: number): Promise<T> {
    this.pending++;
    const result = this.tail.then(job, job);
    this.tail = result
      .catch(() => undefined)
      .then(() => (gapMs > 0 ? new Promise((r) => setTimeout(r, gapMs)) : undefined))
      .finally(() => { this.pending--; });
    return result;
  }
}

export const writeQueue = new SerialQueue();

const traces = new AsyncLocalStorage<ScriptTrace[]>();

/** Run `fn` and collect the scripts its writes handed to osascript (or would have, in dry-run). */
export async function collectTraces<T>(fn: () => Promise<T>): Promise<{ value: T; traces: ScriptTrace[] }> {
  const list: ScriptTrace[] = [];
  const value = await traces.run(list, fn);
  return { value, traces: list };
}

export function recordTrace(t: ScriptTrace): void {
  traces.getStore()?.push(t);
}
