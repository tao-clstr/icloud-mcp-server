# Security policy

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting
(Security tab, "Report a vulnerability") on this repository.

## Threat model

There is no hosted service: the server runs on your machine or in your own Cloudflare account.

- **Credentials.** Your Apple ID and app-specific password live in the macOS Keychain (local mode),
  environment variables (Windows/Linux), or Cloudflare Worker secrets. They are never placed in OAuth
  tokens, never written to the Worker's OAuth store, and never logged.
- **Who can connect.** Only someone with the pairing code (shown in your terminal or deploy output).
  Wrong codes are rate limited (5 per 15 minutes per address). Rotate it with `pairing-code --rotate`
  or `deploy cloudflare --rotate-code`.
- **Tokens.** Access tokens last 1 hour; refresh tokens rotate. They authorize the server only and carry no Apple credentials.
- **Cut access.** Revoke the app-specific password at appleid.apple.com (stops everything), or run
  `uninstall-service` / `npx wrangler delete`.
- **Writes.** Use `--read-only` to remove every tool that sends, creates, changes or deletes.
- **Untrusted content.** Email and event text is untrusted input to your assistant (prompt injection).
- **Native macOS backend.** It uses macOS permissions (Full Disk Access, Calendars, Reminders, Contacts, Photos, Automation), granted to the app that launches the server, and stores no credential. It reads the private databases of Mail, Notes and Messages read-only. `mail_send` and `messages_send` are not listed unless the server starts with `--allow-send`. Note and message text is untrusted input too.
