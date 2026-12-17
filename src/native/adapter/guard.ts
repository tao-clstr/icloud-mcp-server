// Guards and error mapping shared by every adapter method: app enabled, readOnly, allowSend, and conversion of
// internal errors to the consumer's UserError (safe message, contains the exact fix for a missing permission).
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { AppConfig } from "../config.js";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../lib/errors.js";
import { BIN } from "../meta.js";
import type { MessagesBackend } from "../modules/messages/backend.js";
import type { PhotosBackend } from "../modules/photos/backend.js";
import type { AppId } from "../modules/types.js";
import { UserError } from "./icloud-contract.js";
import type { ErrorCtor } from "./types.js";

export interface Guard {
  /** Throws unless the app is enabled. */
  use(app: AppId): void;
  /** Throws unless the app is enabled and readOnly is off. */
  write(app: AppId, what: string): void;
  /** `write` plus apps.<app>.allowSend. */
  send(app: "mail" | "messages"): void;
  /** Maps an internal error to the user-facing error class (other errors are returned unchanged). */
  map(e: unknown): unknown;
  /** Runs `fn` with errors mapped. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  fail(message: string): never;
}

export function mapError(e: unknown, Err: ErrorCtor): unknown {
  if (e instanceof Err) return e;
  if (e instanceof PermissionNeededError) {
    return new Err(e.message.includes(e.instruction) ? e.message : `${e.message.replace(/\.?\s*$/, ".")} ${e.instruction}`);
  }
  if (e instanceof NotFoundError) return new Err(`Not found: ${e.message}`);
  if (e instanceof InvalidInputError) return new Err(e.message);
  // Messages that are already written for the user (no paths of the user's data, no content).
  if (e instanceof Error && /^(Swift helper not found|Mail database not found)/.test(e.message)) return new Err(e.message);
  return e;
}

export function makeGuard(config: AppConfig, Err: ErrorCtor = UserError): Guard {
  const fail = (message: string): never => { throw new Err(message); };
  const use = (app: AppId): void => {
    if (!config.apps[app].enabled) fail(`${app} is disabled in the configuration (apps.${app}.enabled is false).`);
  };
  const write = (app: AppId, what: string): void => {
    use(app);
    if (config.readOnly) fail(`Read-only mode is on: ${what} is not allowed. Set readOnly to false to allow changes.`);
  };
  const map = (e: unknown): unknown => mapError(e, Err);
  return {
    fail,
    use,
    write,
    map,
    send(app) {
      write(app, "sending");
      if (!config.apps[app].allowSend) fail(`Sending is disabled. Set apps.${app}.allowSend to true to enable it.`);
    },
    async run<T>(fn: () => Promise<T>): Promise<T> {
      try {
        return await fn();
      } catch (e) {
        throw map(e);
      }
    },
  };
}

type AnyFn = (...args: never[]) => unknown;

/**
 * Wraps a raw app backend: every method first passes `gate(method)` (throws for a disabled app, readOnly, allowSend),
 * errors are mapped, and `overrides` replace methods. Sync methods stay sync.
 */
export function guarded<T extends object>(
  backend: T,
  guard: Guard,
  gate: (method: string) => void,
  overrides: { [K in keyof T]?: T[K] } = {},
): T {
  return new Proxy(backend, {
    get(target, prop, receiver) {
      const value = (overrides as Record<PropertyKey, unknown>)[prop] ?? Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || typeof prop !== "string") return value;
      return (...args: unknown[]) => {
        const sync = SYNC_METHODS.has(prop);
        let out: unknown;
        try {
          gate(prop);
          out = Reflect.apply(value as AnyFn, target, args);
        } catch (e) {
          // Async methods never throw synchronously: the caller always gets a rejected promise.
          const mapped = guard.map(e);
          if (sync) throw mapped;
          return Promise.reject(mapped);
        }
        if (out && typeof (out as PromiseLike<unknown>).then === "function") return guard.run(() => Promise.resolve(out));
        return out;
      };
    },
  });
}

/** Methods of the wrapped backends that are synchronous by contract. */
const SYNC_METHODS: ReadonlySet<string> = new Set(["exportDir"]);

/** Notes: create, update, append and move are writes. */
export const NOTES_WRITES: ReadonlySet<string> = new Set(["createNote", "updateNote", "appendToNote", "moveNote"]);
/** Music: anything that changes playback state or the library. */
export const MUSIC_WRITES: ReadonlySet<string> = new Set(["playback", "play", "createPlaylist", "addToPlaylist"]);

export function guardMessages(inner: MessagesBackend, config: AppConfig, guard: Guard): MessagesBackend {
  return guarded(inner, guard, (m) => (m === "send" ? guard.send("messages") : guard.use("messages")), {
    // The caller cannot widen the SMS fallback: it comes from the configuration only.
    async send(req, _opts) {
      if (!!req.address === !!req.chatGuid) guard.fail("Provide exactly one of address or chatGuid.");
      if (!req.text && !req.attachmentPath) guard.fail("Provide text or attachmentPath.");
      if (req.attachmentPath) {
        let isFile = false;
        try { isFile = isAbsolute(req.attachmentPath) && existsSync(req.attachmentPath) && statSync(req.attachmentPath).isFile(); } catch { /* handled below */ }
        if (!isFile) guard.fail("attachmentPath must be the absolute path of an existing file.");
      }
      return inner.send(req, { smsFallback: config.apps.messages.smsFallback === true });
    },
  });
}

/** Photos: every method that changes the library (or creates files in it). `trash` also needs apps.photos.allowDelete. */
export const PHOTOS_WRITES: ReadonlySet<string> = new Set(["createAlbum", "addToAlbum", "removeFromAlbum", "setFavorite", "importFile", "trash"]);

export function guardPhotos(inner: PhotosBackend, guard: Guard, config?: AppConfig): PhotosBackend {
  return guarded(
    inner,
    guard,
    (m) => {
      if (!PHOTOS_WRITES.has(m)) return guard.use("photos");
      guard.write("photos", m);
      if (m === "trash" && (config?.apps.photos as { allowDelete?: boolean } | undefined)?.allowDelete !== true) {
        guard.fail("Moving photos to Recently Deleted is disabled. Set apps.photos.allowDelete to true to enable it.");
      }
    },
    {
      // Showing the macOS prompt is a human gesture, never something the adapter does on a caller's behalf.
      async requestAccess() {
        return guard.fail(`Photos access cannot be requested from here. Run \`${BIN} grant photos\` once from a terminal, then restart the app that runs this server.`);
      },
    },
  );
}
