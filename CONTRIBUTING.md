# Contributing

Thanks for helping. Node 22.13+ (the native backend uses `node:sqlite`).

```bash
npm install
npm run lint     # tsc --noEmit
npm test         # no network, no real account, no real Apple app
npm run build
```

- Add a tool in `src/mcp.ts` with its `readOnly` flag and annotations, a service method in `src/types.ts`, and tests with the fake backend. Keep the convention: snake_case names and arguments on both backends.
- The native macOS backend lives in `src/native/` and its tests in `test/native`. Tests must never make a real native call: no real Mail, EventKit, Contacts, Photos, Music or AppleScript, no permission prompt. Use fixture databases, the helper's synthetic store and dry-run.
- The Swift helper (`helper/`, serves Calendar, Reminders, Contacts, Photos) is built with `scripts/build-helper.sh` (`npm run build:helper`; needs the Xcode command line tools).
- The Cloudflare Worker (`src/worker/`) must not import Node-only modules or `src/native`. Worker end-to-end tests: `WORKER_E2E=1 npx vitest run test/worker-e2e.test.ts test/worker-dav.test.ts`.
- Never include real credentials, tokens, or mail, note or message content in tests, issues or logs.
- Open an issue before a large change.
