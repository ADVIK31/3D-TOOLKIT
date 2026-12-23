# Security model

## What is enforced
- **Filesystem:** `projectRoot` must be inside an operator root; every path is resolved through symlinks and must stay
  inside it. Writes are off by default, never overwrite silently, and keep a `.bak` when overwriting.
- **Network:** navigations (including iframes) need an allowlisted host whose every resolved address is public.
  Sub-resources and WebSockets may reach public hosts but not private ones. Cloud metadata addresses are always
  refused.
- **Egress proxy:** browser traffic goes through a loopback proxy that checks every connection, redirect hops
  included, and connects to the address it checked (no DNS-rebinding window). WebRTC non-proxied UDP is disabled.
  Playwright's request interception alone does **not** see redirects; do not remove the proxy.
- **Processes:** fixed argument vectors, no shell, minimal environment, timeouts and output caps. Blender runs with
  embedded-script auto-execution disabled.
- **Browser:** no permissions, downloads or service workers; dialogs dismissed; no typing into password fields;
  no arbitrary JavaScript actions; login and CAPTCHA walls are reported, not bypassed.
- **Logs:** stderr only, with credential patterns and secret-named environment values redacted.

## Known gaps (read before exposing this to untrusted agents or content)
- **Redirects to a public off-allowlist host:** Chromium follows them, so that host receives a request. The tool
  then fails or discards the page, so nothing from it is returned.
- **Lighthouse** (`lighthouse: true`) drives Chromium itself. It goes through the proxy (no internal addresses) but
  without the navigation allowlist. This path has not been run.
- **Local processes** can use the proxy's loopback port while a tool runs, under the same policy.
- **Hostile content:** for untrusted targets also run the server in a container with egress filtering.
- **Sub-resources** from public third-party hosts are fetched, so pages render correctly.
- **robots.txt** that cannot be fetched at all produces a warning and the run continues (5xx blocks).
- **Login/CAPTCHA detection** is heuristic.
- **Redaction** is pattern-based and cannot recognise every secret.
- **Transport:** stdio only. Do not put it behind a network port without adding authentication and TLS.
