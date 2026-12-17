// Seam between the Photos logic and the Swift helper: tests inject a fake instead of spawning the binary.
export type HelperCall = <T>(command: string, payload: unknown, timeoutMs: number) => Promise<T>;
