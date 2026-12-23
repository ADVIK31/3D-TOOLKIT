# Architecture

```
packages/
  core/      policy and primitives: schemas, config, path sandbox, SSRF/robots guard, redaction, processes, glTF, colour
  server/    tools/ (one module each), lib/ (guarded browser, egress proxy), registry (validate, time out, log), MCP over stdio
  cli/       commands generated from the tool schemas; runs tools in-process through the same registry
  adapters/  stub: MCP client config snippets
```

Every call, from MCP or CLI, goes through `ToolRunner.invoke`: input schema check, concurrency limit, timeout,
handler, output schema check, redacted audit log on stderr.

To add a tool: create `packages/server/src/tools/<name>.ts` with `defineTool`, list it in `tools/index.ts`, add a
test and run `npm run docs`.

## Deviations from the implementation plan

- **JSON-RPC and validation are in-house** (the plan allows a compliant custom server). This keeps the runtime
  dependency list to `commander` plus optional tools. The validator covers only the JSON Schema subset used here.
  Swapping in the official MCP SDK and Ajv is a contained change in `mcp.ts` and `schema.ts`.
- **Tests use `node:test`** rather than Jest.
- **Operator roots.** `projectRoot` is agent-supplied, so it must also fall inside a root set at startup.
- **`allowLocal`** must be set on both the call and the server.
- **Additive fields** such as `warnings`, `inferred`, `provenance` and `validation` appear in some outputs.
- **responsive_3d_adapter** requires `projectRoot` (the plan omitted it, but screenshots need the sandbox).
- **screenshot_analyzer** and the adapter also accept image data URLs, so results chain without writing files.
- **Blender** uses a constant `--python-expr` script with paths passed as arguments, not interpolated.
- An extra `echo` diagnostic tool, plus CLI `doctor`, `list`, `schema` and `config` commands.
