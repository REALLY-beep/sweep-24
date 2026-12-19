# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.7.x (latest) | ✅ |
| < 0.7 | ❌ |

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

- Prefer GitHub's private vulnerability reporting: open the repository's **Security** tab → **Report a vulnerability** (Private Vulnerability Reporting).
- If that is unavailable, email the maintainer at **any0riginally@gmail.com** with `SWEEP (24) security` in the subject.

Please include:

- a description of the issue and its impact;
- steps to reproduce (proof-of-concept if possible);
- affected version/commit and environment (desktop app or web version, OS, browser);
- any suggested fix or mitigation.

You can expect an initial acknowledgement within a few days. This is a volunteer project, so fixes are best-effort; please allow reasonable time before public disclosure. We will credit reporters in the release notes unless you prefer to stay anonymous.

## Scope and security model

SWEEP (24) is a local, single-user tool with **no authentication**:

- The server binds to `127.0.0.1` by default. Setting `HOST` to a non-loopback address logs a warning; exposing the console to the internet is the operator's responsibility (use a reverse proxy with TLS and access control).
- The desktop app's embedded core listens on `127.0.0.1` only; its window uses `contextIsolation`, `sandbox`, `nodeIntegration: false` and `webSecurity: true`.
- HTML responses send a strict `Content-Security-Policy` (no inline or remote scripts) plus `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`.
- External links from the desktop app open in the system browser only for allowlisted HTTPS hosts (`olx.kz` and subdomains, GitHub, Telegram and common donation hosts; extend with `SWEEP_ALLOWED_EXTERNAL_HOSTS`).
- Auto-update downloads release archives only from `github.com/REALLY-beep/sweep-24`, accepts only stable `vX.Y.Z` releases with the exact `SWEEP-24-<version>-win32-x64.zip` asset, requires a matching SHA-256 in both the GitHub API `digest` and the `.sha256` asset (refuses missing or conflicting checksums), extracts with zip-slip/ADS/duplicate/symlink/size checks, and exposes update IPC only to the main window through a narrow preload bridge with sender validation. The update replaces only the application folder; `%APPDATA%\SWEEP 24` user data is never moved, and a database snapshot is kept until the new version confirms startup.
- Desktop background/autostart preferences are exposed through the same narrow preload bridge (`window.sweepDesktop.preferences`): IPC accepts only the two boolean fields `background` and `autostart` from the main window top frame on the console origin and path, and stores them in `%APPDATA%\SWEEP 24\desktop-settings.json`; autostart is registered only in packaged builds. Background mode defaults to on when that file is missing or invalid (explicitly saved `background: false` stays off); the internal one-time `hintShown` flag is persisted by the main process and cannot be set through IPC.
- Telegram delivery is driven by the local notification queue: the bot token is read only on the server, redacted in errors and logs, and never sent to the browser; message text and links are HTML-escaped, and links are included only for canonical `https://*.olx.kz` URLs.
- Secrets (Telegram bot token, `.env`) are never sent to the browser or committed; `.env*`, databases and logs are git-ignored.
- The app does not bypass CAPTCHAs or platform protections, and never sends automatic messages to sellers.

Out of scope: issues that require an already-compromised machine, social engineering, missing authentication on an intentionally public non-loopback deployment, or vulnerabilities in third-party sites (OLX.kz, Telegram, GitHub) and in the unsigned Windows binary's SmartScreen reputation.
