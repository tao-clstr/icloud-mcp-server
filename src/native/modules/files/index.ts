// Files and iCloud Drive module: Spotlight search + confined filesystem access under the iCloud Drive root.
// Read tools work without launching any app. Reading ~/Library/Mobile Documents needs Full Disk Access.
import { statSync } from "node:fs";
import type { AppConfig } from "../../config.js";
import { statusTool } from "../status-tool.js";
import type { AppModule, ModuleStatus } from "../types.js";
import { realDeps, type FilesDeps } from "./deps.js";
import { FDA_FIX, configuredRoot } from "./paths.js";
import { buildTools } from "./tools.js";

export function buildModule(deps: FilesDeps = realDeps): AppModule {
  const mod: AppModule = {
    id: "files",
    title: "Files and iCloud Drive",
    tools: buildTools(deps),
    // Passive: one stat of the root; never lists it, never opens a file (no permission prompt).
    async status(config: AppConfig): Promise<ModuleStatus> {
      const root = configuredRoot(config.apps.files as unknown as Record<string, unknown>, deps.home());
      const write = config.apps.files.allowWrite && !config.readOnly ? "writes enabled" : "read-only";
      try {
        if (!statSync(root).isDirectory()) return { app: "files", available: false, permission: "unknown", detail: "The configured root is not a folder." };
        return { app: "files", available: true, permission: "unknown", detail: `iCloud Drive root found (${write}). Spotlight search needs no extra permission; listing and reading need Full Disk Access (or iCloud Drive access under Files & Folders).`, fix: FDA_FIX };
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EACCES") return { app: "files", available: false, permission: "denied", detail: "macOS denies access to the iCloud Drive folder.", fix: FDA_FIX };
        return { app: "files", available: false, permission: "unknown", detail: "iCloud Drive root not found. Sign in to iCloud with iCloud Drive enabled, or set apps.files.root." };
      }
    },
  };
  mod.tools.push(statusTool("files", () => mod));
  return mod;
}

export const module: AppModule = buildModule();
