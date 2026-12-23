import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { page, startSite, tmpProject } from '../helpers/index.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CLI = path.join(repo, 'packages/cli/dist/bin.js');
const SERVER = path.join(repo, 'packages/server/dist/bin.js');

// async spawn: the local test site lives in this process, so the event loop must not be blocked
function cli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { cwd, maxBuffer: 20 * 1024 * 1024, timeout: 90_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

describe('CLI and server processes', () => {
  const root = tmpProject({ 'site.html': page('<h1 style="color:#ff6600">Orange</h1><p style="color:#222222">Body</p>') });

  it('echo round-trips; exit codes separate tool and usage errors', async () => {
    const ok = await cli(['echo', '--input', '{"message":"hello"}'], root);
    assert.deepEqual(JSON.parse(ok.stdout), { message: 'hello' });
    const tool = await cli(['analyze-screenshot', '--image-path', '../x.png'], root);
    assert.equal(tool.code, 1);
    assert.equal(JSON.parse(tool.stderr).error.code, 'PATH_FORBIDDEN');
    assert.equal((await cli(['echo', '--input', '{oops'], root)).code, 2);
  });

  it('every command has help text', async () => {
    const help = (await cli(['--help'], root)).stdout;
    for (const name of ['reference-analyzer', 'screenshot-analyzer', 'video-analyzer', 'scene-architect', 'material-lighting-assistant', 'animation-architect', 'design-intelligence', 'browser-qa', 'performance-analyzer-3d', 'blender-asset-assistant', 'responsive-3d-adapter', 'error-diagnostic', 'serve']) {
      assert.ok(help.includes(name), name);
    }
    assert.match((await cli(['browser-qa', '--help'], root)).stdout, /--url <string>[\s\S]*--allow-host/);
  });

  it('prints client configs that point at a real server script, and a dependency report', async () => {
    const vscode = JSON.parse((await cli(['config', 'vscode', '--root', root], root)).stdout);
    const [script, flag, dir] = vscode.servers['3d-web-toolkit'].args;
    assert.ok(fs.existsSync(script), script);
    assert.deepEqual([flag, dir], ['--root', root]);
    const desktop = JSON.parse((await cli(['config', 'claude-desktop'], root)).stdout);
    assert.ok(desktop.mcpServers['3d-web-toolkit']);
    assert.match((await cli(['config', 'claude-code'], root)).stdout, /^claude mcp add 3d-web-toolkit -- node /);
    assert.equal((await cli(['config', 'emacs'], root)).code, 2);
    const doctor = await cli(['doctor'], root);
    assert.match(doctor.stdout, /ok\s+ffmpeg/);
    assert.match(doctor.stdout, /\s+blender\s+/);
    assert.equal(JSON.parse((await cli(['schema', 'browser-qa'], root)).stdout).name, 'browser_qa');
  });

  it('chains reference -> design tokens -> scene -> browser QA', async () => {
    const ref = await cli(['reference-analyzer', '--html-path', 'site.html', '--output', 'ref.json'], root);
    assert.equal(ref.code, 0, ref.stderr);
    const report = JSON.parse(fs.readFileSync(path.join(root, 'ref.json'), 'utf8'));
    const colors = report.styles.filter((s: any) => s.kind === 'color').map((s: any) => s.color);
    const tokens = JSON.parse((await cli(['extract-design-tokens', '--input', JSON.stringify({ observedColors: colors })], root)).stdout);
    assert.equal(tokens.colorRoles.primary, '#ff6600');
    const sceneSpec = { background: tokens.colorRoles.background, objects: [{ type: 'torus', color: tokens.colorRoles.primary }] };
    const scene = await cli(['build-scene', '--write-outputs', '--input', JSON.stringify({ sceneSpec })], root);
    assert.equal(scene.code, 0, scene.stderr);
    assert.match(fs.readFileSync(path.join(root, 'scene/Scene.tsx'), 'utf8'), /#ff6600/);

    const site = await startSite({ '/': { body: page('<h1>Ok</h1>') } });
    try {
      const qa = await cli(['run-browser-qa', '--url', site.url, '--allow-host', '127.0.0.1', '--allow-local'], root);
      assert.equal(qa.code, 0, qa.stderr);
      const out = JSON.parse(qa.stdout);
      assert.equal(out.passed, true, out.errors.join('\n'));
      assert.match(out.screenshots[0], /chars; use --full/);
    } finally {
      await site.close();
    }
  });

  it('serves MCP over real stdio with protocol-only stdout and redacted logs', async () => {
    const child = spawn(process.execPath, [SERVER, '--root', root], { env: { ...process.env, MY_SECRET_TOKEN: 'zzz-very-secret-zzz' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    for (const m of [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { message: 'zzz-very-secret-zzz' } } },
    ]) {
      child.stdin.write(JSON.stringify(m) + '\n');
    }
    child.stdin.end();
    const code = await new Promise((r) => child.on('close', r));
    assert.equal(code, 0, stderr);
    const messages = stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(messages.length, 2);
    assert.match(stderr, /"event":"tool_call"/);
    assert.doesNotMatch(stderr, /zzz-very-secret-zzz/);
  });
});
