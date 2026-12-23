import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ToolkitError,
  assertNotInternal,
  assertUrlAllowed,
  buildGlb,
  createConfig,
  createLogger,
  createRedactor,
  extractStaticFacts,
  hostMatches,
  isPrivateAddress,
  normalizeHex,
  parseGlb,
  parseHtml,
  parseRobots,
  resolveInside,
  resolveProjectRoot,
  robotsAllows,
  runCommand,
  summarizeGltf,
  validateAgainstSchema,
  writeFileSafe,
  configFromEnv,
} from '@3dx/core';
import { tmpProject } from '../helpers/index.js';

const isCode = (code: string) => (e: unknown) => e instanceof ToolkitError && e.code === code;

describe('filesystem sandbox', () => {
  it('blocks traversal, absolute escapes, NUL bytes and symlink escapes', () => {
    const outside = tmpProject({ 'secret.txt': 's' });
    const root = tmpProject({ 'a/b.txt': 'ok' });
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction'); // junctions need no admin rights on Windows
    assert.equal(resolveInside(root, 'a/b.txt', { mustExist: true }), path.join(root, 'a/b.txt'));
    for (const bad of ['../secret.txt', 'a/../../x', '/etc/passwd', 'link/secret.txt', 'link/new-file.txt', 'a\0b']) {
      assert.throws(() => resolveInside(root, bad), isCode('PATH_FORBIDDEN'), bad);
    }
    assert.throws(() => resolveInside(root, 'nope.txt', { mustExist: true }), isCode('NOT_FOUND'));
    assert.ok(resolveInside(root, '..valid-name'), 'names that merely start with dots are fine');
  });

  it('restricts projectRoot to operator roots', () => {
    const root = tmpProject({ 'sub/x': '' });
    const cfg = createConfig({ roots: [root] });
    assert.equal(resolveProjectRoot(path.join(root, 'sub'), cfg), path.join(root, 'sub'));
    assert.throws(() => resolveProjectRoot('/', cfg), isCode('PATH_FORBIDDEN'));
  });

  it('writes only when enabled and never silently overwrites', async () => {
    const root = tmpProject();
    await assert.rejects(writeFileSafe(root, 'o.txt', '1', createConfig({ roots: [root] })), isCode('WRITE_NOT_ENABLED'));
    const cfg = createConfig({ roots: [root], writeOutputs: true });
    await writeFileSafe(root, 'd/o.txt', '1', cfg);
    await assert.rejects(writeFileSafe(root, 'd/o.txt', '2', cfg), isCode('PATH_FORBIDDEN'));
    const res = await writeFileSafe(root, 'd/o.txt', '2', cfg, { overwrite: true });
    assert.equal(res.backup, 'd/o.txt.bak');
    assert.equal(fs.readFileSync(path.join(root, 'd/o.txt.bak'), 'utf8'), '1');
  });
});

describe('schema validation', () => {
  const schema = { type: 'object', properties: { u: { type: 'string', format: 'uri' }, n: { type: 'number', minimum: 1 } }, required: ['u'], additionalProperties: false };
  it('reports type, format, range, required and unknown-key problems', () => {
    assert.deepEqual(validateAgainstSchema(schema, { u: 'https://a.example', n: 2 }), []);
    assert.equal(validateAgainstSchema(schema, {}).length, 1);
    assert.equal(validateAgainstSchema(schema, { u: 'nope', n: 0, z: 1 }).length, 3);
    assert.equal(validateAgainstSchema(schema, []).length, 1);
    assert.equal(validateAgainstSchema(schema, JSON.parse('{"u":"https://a.example","__proto__":{"x":1}}')).length, 1);
  });
});

describe('redaction', () => {
  it('scrubs tokens, headers, secret keys and secret env values', () => {
    const r = createRedactor({ env: { MY_API_TOKEN: 'hunter2hunter2' } });
    for (const s of ['Authorization: Bearer abcdefghijklmnop', 'Cookie: sid=abc123def; x=1', 'api_key=supersecretvalue', 'value hunter2hunter2 here', 'ghp_' + 'a'.repeat(30)]) {
      assert.match(r.redactString(s), /REDACTED/, s);
      assert.doesNotMatch(r.redactString(s), /abcdefghijklmnop|abc123def|supersecretvalue|hunter2|aaaaaaaaaa/);
    }
    assert.deepEqual(r.redactValue({ password: 'x', nested: { token: 'y', ok: 'z' } }), { password: '[REDACTED]', nested: { token: '[REDACTED]', ok: 'z' } });
  });
  it('is applied by the logger', () => {
    const lines: string[] = [];
    createLogger({ sink: (l) => lines.push(l), level: 'info' }).info('x', { url: 'https://a.example/?token=abc123456' });
    assert.doesNotMatch(lines[0]!, /abc123456/);
  });
});

describe('SSRF guard', () => {
  const pub = async () => ['93.184.216.34'];
  const open = createConfig({ allowedHosts: ['example.com', '*.cdn.example', '127.0.0.1', '2130706433', 'localhost', '[::1]', '::1', '::ffff:7f00:1', '169.254.169.254'] });

  it('classifies private and public addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '2002:7f00:1::']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '172.32.0.1']) assert.equal(isPrivateAddress(ip), false, ip);
  });

  it('matches host patterns exactly', () => {
    assert.ok(hostMatches('A.cdn.example', '*.cdn.example'));
    assert.ok(!hostMatches('cdn.example', '*.cdn.example'));
    assert.ok(!hostMatches('evilcdn.example', '*.cdn.example'));
    assert.ok(!hostMatches('example.com.evil.test', 'example.com'));
  });

  it('denies everything by default', async () => {
    await assert.rejects(assertUrlAllowed('https://example.com', createConfig(), pub), isCode('URL_FORBIDDEN'));
  });

  it('rejects disguised loopback targets, credentials and other protocols', async () => {
    for (const u of ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://localhost/', 'https://user:pw@example.com/', 'file:///etc/passwd', 'ftp://example.com/', 'https://example.com@evil.test/']) {
      await assert.rejects(assertUrlAllowed(u, open, async () => ['127.0.0.1']), isCode('URL_FORBIDDEN'), u);
    }
  });

  it('checks every resolved address (rebinding-style answers)', async () => {
    await assert.rejects(assertUrlAllowed('https://example.com', open, async () => ['93.184.216.34', '10.0.0.5']), isCode('URL_FORBIDDEN'));
    assert.equal((await assertUrlAllowed('https://example.com/x', open, pub)).pathname, '/x');
  });

  it('allows loopback only with allowLocal, and never cloud metadata', async () => {
    const local = createConfig({ allowedHosts: ['127.0.0.1', '169.254.169.254'], allowLocal: true });
    await assertUrlAllowed('http://127.0.0.1:3000/', local);
    await assert.rejects(assertUrlAllowed('http://169.254.169.254/latest/meta-data', local), isCode('URL_FORBIDDEN'));
  });

  it('lets sub-resources reach public hosts but not internal ones', async () => {
    const cfg = createConfig({ allowedHosts: ['example.com'] });
    await assertNotInternal('https://fonts.other.test/a.woff2', cfg, pub);
    await assertNotInternal('data:image/png;base64,AAAA', cfg, pub);
    for (const u of ['http://169.254.169.254/', 'http://192.168.0.1/', 'http://printer.local/', 'file:///etc/passwd']) {
      await assert.rejects(assertNotInternal(u, cfg, pub), isCode('URL_FORBIDDEN'), u);
    }
  });
});

describe('robots.txt', () => {
  it('uses the longest match and lets Allow win ties', () => {
    const g = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/ok\nDisallow: /*.pdf$\n\nUser-agent: otherbot\nDisallow: /');
    const ua = 'Mozilla/5.0 (compatible; 3d-web-toolkit/0.1)';
    assert.equal(robotsAllows(g, ua, '/'), true);
    assert.equal(robotsAllows(g, ua, '/private/x'), false);
    assert.equal(robotsAllows(g, ua, '/private/ok'), true);
    assert.equal(robotsAllows(g, ua, '/a.pdf'), false);
    assert.equal(robotsAllows(g, ua, '/a.pdf?x'), true);
    assert.equal(robotsAllows(parseRobots('User-agent: 3d-web-toolkit\nDisallow: /'), ua, '/'), false);
  });
});

describe('glTF, HTML, colour, process and config helpers', () => {
  it('summarises a GLB', () => {
    const glb = buildGlb({ asset: { version: '2.0' }, accessors: [{ count: 4 }, { count: 6 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], materials: [{}] });
    const s = summarizeGltf(parseGlb(glb).json);
    assert.deepEqual([s.meshes, s.vertices, s.triangles, s.materials], [1, 4, 2, 1]);
    assert.throws(() => parseGlb(Buffer.from('not a glb at all, sorry!!')), isCode('INVALID_INPUT'));
  });

  it('parses HTML without executing or recursing into hostile input', () => {
    const deep = parseHtml('<div>'.repeat(100_000));
    assert.equal(deep.truncated, true);
    JSON.stringify(deep.root);
    const facts = extractStaticFacts(parseHtml('<html lang="en"><head><title>T</title><style>body{color:#112233;background:url(bg.png)}</style></head><body><script>var s="<img src=no.png>"</script><img src="a.png"><link rel="stylesheet" href="s.css"></body></html>'));
    assert.deepEqual(facts.images.sort(), ['a.png', 'bg.png']);
    assert.deepEqual(facts.stylesheets, ['s.css']);
    assert.equal(facts.colors['#112233'], 1);
    assert.equal(facts.title, 'T');
  });

  it('normalises colours', () => {
    assert.equal(normalizeHex('#F00'), '#ff0000');
    assert.equal(normalizeHex('rgb(0 128 255 / 50%)'), '#0080ff');
    assert.equal(normalizeHex('hsl(120, 100%, 50%)'), '#00ff00');
    assert.equal(normalizeHex('"/><script>'), null);
  });

  it('runs commands without a shell, with a scrubbed environment and a timeout', async () => {
    process.env.SUPER_SECRET_TOKEN = 'do-not-leak-this';
    const r = await runCommand(process.execPath, ['-e', 'console.log(process.argv[1], process.env.SUPER_SECRET_TOKEN ?? "unset")', '; echo pwned $(id)'], { timeoutMs: 5000 });
    delete process.env.SUPER_SECRET_TOKEN;
    assert.equal(r.stdout.trim(), '; echo pwned $(id) unset');
    const slow = await runCommand(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)'], { timeoutMs: 300 });
    assert.equal(slow.timedOut, true);
  });

  it('reads policy from the environment', () => {
    const c = configFromEnv({ URL_ALLOWLIST: 'A.com, b.com', ALLOW_LOCAL: '1', RESPECT_ROBOTS: '0' });
    assert.deepEqual([c.allowedHosts, c.allowLocal, c.writeOutputs, c.respectRobots], [['a.com', 'b.com'], true, false, false]);
  });
});
