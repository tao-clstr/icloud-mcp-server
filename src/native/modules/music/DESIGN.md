# Music module design

Scope: the local Music app (library, playback, playlists). The online Apple Music catalog is out of scope: it needs a paid developer token.

- `backend.ts`: JSON-serializable request/response types and the `MusicBackend` interface.
- `native.ts`: `createNativeBackend(config)`, JXA via `runJXA`, usable without the MCP server. Backend chosen by `apps.music.backend` (default `native`).
- `scripts.ts`: constant JXA sources. User data arrives only as JSON in `argv[0]`.
- `tools.ts`: the MCP tools. `index.ts`: module and passive `status()`.

Choices: items are identified by persistent ID, never title (typographic apostrophes, quotes, emoji are safe). Reads use batch property arrays and `whose` filters evaluated by Music. Lists are bounded (`limit` max 200) and return `total` and `truncated`. Folder paths are resolved level by level. No tool deletes tracks or playlists. Process timeouts apply (60 s reads, 30 s others).

The library file (`~/Music/Music/Music Library.musiclibrary/Library.musicdb`) is a binary format: no direct reading. Not supported: playing an album as such, creating folders.
