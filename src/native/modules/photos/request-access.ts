// Explicit authorization request. Only the human-run CLI (`<bin> grant photos`) calls it; it is deliberately not
// an MCP tool, so the model can never trigger the macOS prompt.
import { createNativeBackend } from "./native.js";
import type { PhotosAuth } from "./backend.js";

export async function requestPhotosAccess(): Promise<PhotosAuth> {
  return createNativeBackend().requestAccess();
}
