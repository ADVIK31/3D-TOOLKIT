# Verification status (2026-12-23)

Built and tested offline on Linux with Node 22.

## Tested
`npm test` equivalents (unit, integration, end-to-end): all 54 tests pass, against real Chromium (Playwright 1.63),
sharp 0.35, FFmpeg and TypeScript 6.0. Includes path traversal, symlink escape, SSRF forms, redirects to internal
hosts, secret redaction and the MCP stdio protocol.

## Not tested: check before relying on these
- **`npm install` from these package.json files.** No registry access; modules were linked by hand. There is no
  lockfile yet.
- **Lint (ESLint), Prettier and the GitHub Actions workflow** have never run.
- **Blender:** only a stand-in executable. No real Blender export has been made.
- **Real R3F types:** scene code is syntax-checked; the type-check path was tested with stub typings, and generated
  scenes have never been rendered. Generated Motion/GSAP snippets are syntax-checked only.
- **Lighthouse, tesseract.js, axe-core:** only the "not installed" paths ran.
- **Windows, macOS, Node 20.**
- **Public internet sites:** all browser tests used local pages.
- **MCP clients:** tested with hand-written JSON-RPC, not with VS Code or Claude Desktop.

## Short of the plan
- Coverage is below the 90% target. Code that runs inside the browser page is not counted by Node, which accounts for
  part of the gap, not necessarily all of it.
- No published package or release tag.
