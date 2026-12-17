// Music module: local Music app (library, playback, playlists) through a pluggable backend.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { AppConfig } from "../../config.js";
import { InvalidInputError } from "../../lib/errors.js";
import { statusTool } from "../status-tool.js";
import type { AppModule, ModuleStatus } from "../types.js";
import type { MusicBackend } from "./backend.js";
import { createNativeBackend, type NativeBackendConfig } from "./native.js";
import { buildTools } from "./tools.js";

export interface MusicDeps {
  /** Passive process check (never launches anything). */
  isRunning(): Promise<boolean>;
  /** Passive install check. */
  isInstalled(): boolean;
  /** Backend factory, given the backend name and a success callback. */
  makeBackend(name: string, base: NativeBackendConfig): MusicBackend;
}

const defaults: MusicDeps = {
  isRunning: () => new Promise((resolve) => { execFile("/usr/bin/pgrep", ["-x", "Music"], (err) => resolve(!err)); }),
  isInstalled: () => ["/System/Applications/Music.app", "/Applications/Music.app"].some((p) => existsSync(p)),
  makeBackend(name, base) {
    if (name !== "native") throw new InvalidInputError(`Unknown music backend "${name}" (only "native" exists)`);
    return createNativeBackend(base);
  },
};

export function buildModule(deps: MusicDeps = defaults): AppModule {
  let granted = false;
  const cache = new Map<string, MusicBackend>();
  const getBackend = (appConfig: Record<string, unknown>): MusicBackend => {
    const name = typeof appConfig.backend === "string" ? appConfig.backend : "native";
    let b = cache.get(name);
    if (!b) { b = deps.makeBackend(name, { onSuccess: () => { granted = true; } }); cache.set(name, b); }
    return b;
  };
  const mod: AppModule = {
    id: "music",
    title: "Music",
    tools: buildTools(getBackend),
    async status(_config: AppConfig): Promise<ModuleStatus> {
      const installed = deps.isInstalled();
      if (!installed) return { app: "music", available: false, permission: "unknown", detail: "Music.app not found." };
      const running = await deps.isRunning();
      return {
        app: "music", available: true, permission: granted ? "granted" : "unknown",
        detail: `Music is installed and ${running ? "running" : "not running (tools may launch it in the background)"}. Automation permission is only known after a first successful call.`,
        fix: granted ? undefined : "If a tool reports a permission error: System Settings > Privacy & Security > Automation > Music.",
      };
    },
  };
  mod.tools.push(statusTool("music", () => mod));
  return mod;
}

export const module: AppModule = buildModule();
