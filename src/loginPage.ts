/* Single HTML page (login / error). Everything interpolated is escaped. No external JS, fonts or images. */

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export interface PageHeaders { [k: string]: string }

export function pageHeaders(formActionOrigins: string[] = []): PageHeaders {
  const fa = ["'self'", ...formActionOrigins].join(' ');
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${fa}; base-uri 'none'; frame-ancestors 'none'`,
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
}

const CSS = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f5f5f7;color:#1d1d1f;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}
main{background:#fff;max-width:440px;width:100%;padding:28px 24px;border-radius:14px;box-shadow:0 2px 14px rgba(0,0,0,.12)}
h1{font-size:1.3rem;margin:0 0 .5rem}
p{margin:.5rem 0}
.host{font-weight:600;word-break:break-all}
.err{background:#fde8e8;color:#8a1111;border:1px solid #e9a4a4;padding:10px 12px;border-radius:8px}
label{display:block;font-weight:600;margin:1rem 0 .25rem}
input[type=text]{width:100%;font:inherit;padding:10px;border:1px solid #6e6e73;border-radius:8px;background:#fff;color:#1d1d1f}
input:focus,button:focus,a:focus{outline:3px solid #0050c8;outline-offset:2px}
.row{display:flex;gap:10px;margin-top:1.25rem}
button{flex:1;font:inherit;font-weight:600;padding:12px;border-radius:8px;border:1px solid #0050c8;cursor:pointer}
button.go{background:#0050c8;color:#fff}
button.no{background:#fff;color:#0050c8}
.small{font-size:.875rem;color:#444}
a{color:#0050c8}
@media (prefers-color-scheme:dark){body{background:#111;color:#f2f2f2}main{background:#1c1c1e}.err{background:#4a1515;color:#ffd6d6;border-color:#8a3a3a}input[type=text]{background:#2a2a2c;color:#f2f2f2;border-color:#98989d}button.go{background:#3b82f6;border-color:#3b82f6;color:#fff}button.no{background:#1c1c1e;color:#8ab4ff;border-color:#8ab4ff}a{color:#8ab4ff}.small{color:#c7c7cc}}
`;

export interface LoginPageOpts {
  redirectHost: string;
  tx: string;
  error?: string;
}

export function renderLoginPage(o: LoginPageOpts): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Connect Claude to your Mac</title><style>${CSS}</style></head>
<body><main>
<h1>Connect Claude to your Mac</h1>
<p>After you approve, you will be sent back to <span class="host">${esc(o.redirectHost)}</span>.</p>
${o.error ? `<p class="err" role="alert">${esc(o.error)}</p>` : ''}
<form method="post" action="/authorize" autocomplete="off">
<input type="hidden" name="tx" value="${esc(o.tx)}">
<label for="pairing_code">Pairing code</label>
<input id="pairing_code" name="pairing_code" type="text" autocomplete="off" required placeholder="XXXX-XXXX" spellcheck="false" autocapitalize="characters" maxlength="32">
<p class="small">Run <code>icloud-mcp-server pairing-code</code> in the Terminal on the Mac that runs this server.</p>
<div class="row"><button class="go" type="submit">Connect</button><button class="no" type="submit" name="deny" value="1" formnovalidate>Cancel</button></div>
</form>
<p class="small">Your iCloud credentials stay in the macOS Keychain on this Mac. They are never sent to Claude.</p>
</main></body></html>`;
}

export function renderErrorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head>
<body><main><h1>${esc(title)}</h1><p class="err" role="alert">${esc(message)}</p><p class="small">You can close this tab and start again from the app.</p></main></body></html>`;
}
