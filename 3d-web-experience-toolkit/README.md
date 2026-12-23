# 3D Web Experience Toolkit

An MCP server and CLI that give AI coding agents (and people) safe, deterministic tools for building 3D web
experiences. Tools return measured facts and clearly labelled suggestions; interpretation is left to the agent.

## Install

Needs Node.js 20+ (developed on 22).

```bash
npm install
npx playwright install chromium   # browser tools
npm run build
npm test                          # also needs ffmpeg on PATH
node packages/cli/dist/bin.js doctor
```

Optional software is detected at runtime; a missing piece produces `DEPENDENCY_MISSING`, not a crash.

| Software | Used by |
| --- | --- |
| Playwright + Chromium | reference_analyzer, browser_qa, performance_analyzer_3d |
| sharp | screenshot_analyzer, responsive_3d_adapter |
| typescript | scene_architect (validation) |
| ffmpeg, ffprobe | video_analyzer |
| Blender | blender_asset_assistant |
| tesseract.js, axe-core, lighthouse | OCR, extra a11y rules, Lighthouse scores |

## CLI

`npm link --workspace @3dx/cli` puts `3dx` on your PATH (or use `node packages/cli/dist/bin.js`).

```bash
3dx echo --input '{"message":"hello"}'
3dx reference-analyzer --url https://example.com --allow-host example.com --output report.json
3dx video-analyzer --video-path demo.mp4 --frames 6 --write-outputs
3dx build-scene --input-file examples/scene_architect.input.json --write-outputs
3dx run-browser-qa --url http://localhost:5173 --allow-host localhost --allow-local
3dx schema browser_qa
```

`--project-root` defaults to the current directory. Exit codes: 0 ok, 1 tool error, 2 usage error.

## MCP server

```bash
3dx config vscode --root /path/to/project        # or claude-desktop, claude-code
node packages/server/dist/bin.js --root /path/to/project --allow-host localhost --allow-local
```

## Safety defaults

| Default | Opt in with | Environment |
| --- | --- | --- |
| Only the current directory is readable | `--root <dir>` | `TOOLKIT_ROOT` |
| No network hosts allowed | `--allow-host <host>` | `URL_ALLOWLIST` |
| localhost / private IPs refused | `--allow-local` (plus the host) | `ALLOW_LOCAL=1` |
| Nothing written to the project | `--write-outputs` | `WRITE_OUTPUTS=1` |
| robots.txt respected | `--no-robots` turns it off | `RESPECT_ROBOTS=0` |

These are set by whoever starts the process. Tool arguments cannot widen them. With writes off, screenshots and
frames come back as data URLs. Details and known gaps: [docs/security.md](docs/security.md).

## Documentation

- [Architecture and deviations from the plan](docs/architecture.md)
- [Tool inventory and schemas](docs/tool-schemas.md)
- [Verification status](docs/verification.md): what has and has not been tested
- [Examples](examples/)
