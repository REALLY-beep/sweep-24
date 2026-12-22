# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.8.x | ✅ |
| 0.7.x | ✅ |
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

SWEEP (24) is a single-user tool. Direct local access is trusted. Remote access is unauthenticated by default until a Mini App URL is configured or `SWEEP_REQUIRE_AUTH=1` is set.

- The server binds to `127.0.0.1` by default. Setting `HOST` to a non-loopback address logs a warning; exposing the console to the internet is the operator's responsibility (use a reverse proxy with TLS and access control).
- The desktop app's embedded core listens on `127.0.0.1` only; its window uses `contextIsolation`, `sandbox`, `nodeIntegration: false` and `webSecurity: true`.
- HTML CSP permits scripts from self and `https://telegram.org` (SDK loaded on Mini App launches). Local framing is denied; remote Mini App framing is limited to `https://web.telegram.org`.
- Before opening an HTTPS tunnel or VPS proxy, set `SWEEP_REQUIRE_AUTH=1`. Preserve the public Host and set forwarding headers at the proxy so traffic cannot appear local. Verify unauthenticated remote API access is rejected. Keep the origin private. Close public access before clearing the Mini App URL.
- Remote Mini App requests use signed `X-Telegram-Init-Data` for the linked owner (maximum age five minutes). Reopen from the bot when it expires. Never log this header, request bodies or pairing links. Telegram configuration, file transfer endpoints, diagnostics, updates and demo ticks are local only.
- External links from the desktop app open in the system browser only for allowlisted HTTPS hosts (`olx.kz` and subdomains, GitHub, Telegram and common donation hosts; extend with `SWEEP_ALLOWED_EXTERNAL_HOSTS`).
- Auto-update downloads release archives only from `github.com/REALLY-beep/sweep-24`, accepts only stable `vX.Y.Z` releases with the exact `SWEEP-24-<version>-win32-x64.zip` asset, requires a matching SHA-256 in both the GitHub API `digest` and the `.sha256` asset (refuses missing or conflicting checksums), extracts with zip-slip/ADS/duplicate/symlink/size checks, and exposes update IPC only to the main window through a narrow preload bridge with sender validation. The update replaces only the application folder; `%APPDATA%\SWEEP 24` user data is never moved, and a database snapshot is kept until the new version confirms startup.
- Desktop background/autostart preferences are exposed through the same narrow preload bridge (`window.sweepDesktop.preferences`): IPC accepts only the two boolean fields `background` and `autostart` from the main window top frame on the console origin and path, and stores them in `%APPDATA%\SWEEP 24\desktop-settings.json`; autostart is registered only in packaged builds. Background mode defaults to on when that file is missing or invalid (explicitly saved `background: false` stays off); the internal one-time `hintShown` flag is persisted by the main process and cannot be set through IPC.
- Enter the personal bot token once in the local desktop app. Electron safeStorage encrypts it for SQLite; status and transfer files omit it. The single-use pairing link grants owner access for the first successful pairing and expires after ten minutes. Keep it private, including browser history. Revoke exposed tokens via @BotFather and remove the local configuration.
- Transfer JSON contains private searches and listing states. Sending it through the bot shares it with Telegram. Keep files, credentials, `.env`, databases and logs out of commits and bug reports.
- The app does not bypass CAPTCHAs or platform protections, and never sends automatic messages to sellers.

Out of scope: issues that require an already-compromised machine, social engineering, missing authentication on an intentionally public non-loopback deployment, or vulnerabilities in third-party sites (OLX.kz, Telegram, GitHub) and in the unsigned Windows binary's SmartScreen reputation.
