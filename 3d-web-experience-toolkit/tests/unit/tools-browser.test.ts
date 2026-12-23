import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { call, expectError, localPolicy, page, runnerFor, startSite, tmpProject, type Route } from '../helpers/index.js';

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const GL_PAGE = page(
  `<h1>Scene</h1><canvas id="c" width="300" height="200" aria-label="demo"></canvas>
<script>
const gl = document.getElementById('c').getContext('webgl');
const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
const p = gl.createProgram();
gl.attachShader(p, sh(gl.VERTEX_SHADER, 'attribute vec2 a; void main(){ gl_Position = vec4(a,0,1); }'));
gl.attachShader(p, sh(gl.FRAGMENT_SHADER, 'void main(){ gl_FragColor = vec4(1,0,0,1); }'));
gl.linkProgram(p); gl.useProgram(p);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0,0, 1,0, 0,1]), gl.STATIC_DRAW);
gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
(function loop(){ gl.drawArrays(gl.TRIANGLES, 0, 3); requestAnimationFrame(loop); })();
</script>`,
);

describe('browser-backed tools', () => {
  let site: Awaited<ReturnType<typeof startSite>>;
  let robotsSite: Awaited<ReturnType<typeof startSite>>;
  const root = tmpProject({
    'public/index.html': page(
      '<header id="top" class="bar"><h1>Hello</h1></header><main><img src="logo.png" alt="logo"><p style="color:#112233">Text</p></main><script src="app.js"></script>',
      '<title>Local</title><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="style.css">',
    ),
    'public/style.css': 'body{font-family:serif;background:#fafafa} .bar{background:#ff8800;height:80px}',
    'public/app.js': 'document.body.appendChild(document.createElement("footer"))',
    'public/logo.png': PNG_1PX,
    'login.html': page('<form><input type="password"></form>'),
    'ssrf.html': page('<img src="http://169.254.169.254/latest/meta-data"><p>x</p>'),
  });

  before(async () => {
    site = await startSite({
      '/': { body: page('<h2>Skips h1</h2><button id="b" onclick="document.title=\'clicked\';console.error(\'boom Bearer abcdefgh12345678\')">Go</button><img src="/missing.png"><input type="password" style="display:none"><p style="color:#bbb">faint</p>') },
      '/gl': { body: GL_PAGE },
    });
    robotsSite = await startSite({ '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /' }, '/': { body: page('x') } });
  });
  after(async () => {
    await site.close();
    await robotsSite.close();
  });

  it('reference_analyzer: local HTML renders with assets, styles, boxes and a screenshot', async () => {
    const out = await call(runnerFor(root), 'reference_analyzer', { htmlPath: 'public/index.html', projectRoot: root });
    assert.equal(out.metadata.mode, 'browser', JSON.stringify(out.warnings));
    assert.equal(out.metadata.title, 'Local');
    assert.equal(out.rootNode.tag, 'body');
    const header = out.rootNode.children[0];
    assert.deepEqual([header.tag, header.id, header.box.h], ['header', 'top', 80]);
    assert.ok(out.styles.some((s: any) => s.color === '#112233'));
    assert.ok(out.styles.some((s: any) => s.color === '#ff8800'));
    assert.deepEqual(out.assets.images, ['/public/logo.png']);
    assert.deepEqual(out.assets.scripts, ['/public/app.js']);
    assert.deepEqual(out.assets.stylesheets, ['/public/style.css']);
    assert.match(out.screenshot, /^data:image\/png;base64,/);
  });

  it('reference_analyzer: static fallback when Chromium is unavailable', async () => {
    const out = await call(runnerFor(root, { chromiumPath: '/nope/chrome' }), 'reference_analyzer', { htmlPath: 'public/index.html', projectRoot: root });
    assert.equal(out.metadata.mode, 'static');
    assert.deepEqual(out.assets.stylesheets, ['style.css']);
    assert.match(out.warnings[0], /static/);
  });

  it('reference_analyzer: enforces policy (login wall, internal sub-resources, file://, allowlist, redirect, robots)', async () => {
    const r = runnerFor(root, localPolicy);
    const fileUrl = pathToFileURL(path.join(root, 'login.html')).href;
    await expectError(r, 'reference_analyzer', { htmlPath: 'login.html', projectRoot: root }, 'BLOCKED');
    const ssrf = await call(r, 'reference_analyzer', { htmlPath: 'ssrf.html', projectRoot: root });
    assert.equal(ssrf.metadata.blockedRequests, 1, JSON.stringify(ssrf.warnings));
    // file:// works only when BOTH the call and the operator allow it; the file then hits the same login wall
    await expectError(r, 'reference_analyzer', { url: fileUrl, allowLocal: true, projectRoot: root }, 'BLOCKED');
    await expectError(r, 'reference_analyzer', { url: fileUrl, projectRoot: root }, 'URL_FORBIDDEN');
    await expectError(runnerFor(root), 'reference_analyzer', { url: fileUrl, allowLocal: true, projectRoot: root }, 'URL_FORBIDDEN');
    await expectError(runnerFor(root), 'reference_analyzer', { url: site.url, projectRoot: root }, 'URL_FORBIDDEN');
    await expectError(r, 'reference_analyzer', { url: robotsSite.url, projectRoot: root }, 'BLOCKED');
    assert.deepEqual(robotsSite.hits, ['/robots.txt'], 'page itself must not be fetched');
  });

  it('redirects cannot reach off-allowlist internal hosts, for pages, images, fetches or clicks', async () => {
    // A real, reachable "internal" service: without the egress proxy the browser would follow redirects straight to it.
    const hits: string[] = [];
    const internal = http.createServer((q, s) => {
      hits.push(q.url!);
      s.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*' }).end('<title>SECRET</title>');
    });
    await new Promise<void>((res) => internal.listen(0, '127.0.0.2', res));
    const routes: Record<string, Route> = {};
    const front = await startSite(routes);
    routes['/r'] = { status: 302, headers: { location: `http://127.0.0.2:${(internal.address() as { port: number }).port}/secret` } };
    routes['/sub'] = { body: page('<h1>x</h1><img src="/r" alt="i"><script>fetch("/r").catch(()=>{})</script><a id="go" href="/r">go</a>') };
    try {
      const r = runnerFor(root, localPolicy);
      for (const tool of ['reference_analyzer', 'performance_analyzer_3d']) {
        await expectError(r, tool, { url: `${front.url}/r`, projectRoot: root }, 'URL_FORBIDDEN');
      }
      const qaDirect = await call(r, 'browser_qa', { url: `${front.url}/r`, viewports: [{ width: 800, height: 600 }], projectRoot: root });
      assert.equal(qaDirect.navigationPass, false);
      assert.equal(qaDirect.screenshots.length, 0);
      const sub = await call(r, 'reference_analyzer', { url: `${front.url}/sub`, projectRoot: root });
      assert.ok(sub.metadata.blockedRequests >= 1, JSON.stringify(sub.warnings));
      const click = await call(r, 'browser_qa', { url: `${front.url}/sub`, actions: [{ type: 'click', selector: '#go' }, { type: 'wait', ms: 500 }], viewports: [{ width: 800, height: 600 }], projectRoot: root });
      assert.equal(click.navigationPass, false, click.errors.join('\n'));
      assert.doesNotMatch(JSON.stringify([sub, click, qaDirect]), /SECRET/);
      assert.deepEqual(hits, [], 'the internal service must never receive a request');
    } finally {
      await front.close();
      internal.closeAllConnections();
      internal.close();
    }
  });

  it('browser_qa: runs actions at two viewports and reports errors, a11y issues and screenshots', async () => {
    const out = await call(runnerFor(root, localPolicy), 'browser_qa', {
      url: site.url,
      actions: [{ type: 'click', selector: '#b' }, { type: 'click', selector: '#nope' }],
      projectRoot: root,
    });
    assert.equal(out.navigationPass, true, JSON.stringify(out.errors));
    assert.equal(out.passed, false);
    const errors = out.errors.join('\n');
    assert.match(errors, /console\.error: boom/);
    assert.doesNotMatch(errors, /abcdefgh12345678/);
    assert.match(errors, /HTTP 404 .*missing\.png/);
    assert.equal(out.viewports.length, 2);
    assert.equal(out.screenshots.length, 2);
    assert.deepEqual(out.actionResults.map((a: any) => a.ok), [true, false, true, false]);
    const rules = out.accessibility.desktop.issues.map((i: any) => i.rule);
    for (const rule of ['image-missing-alt', 'page-missing-h1', 'low-contrast-text']) assert.ok(rules.includes(rule), rule);
    assert.ok(out.accessibility.desktop.ariaSnapshot.includes('button'));
    assert.ok(out.accessibility.desktop.keyboard.tabOrder[0].startsWith('button#b'));
  });

  it('browser_qa: writes screenshots to the project when enabled, and denies localhost by default', async () => {
    const out = await call(runnerFor(root, { ...localPolicy, writeOutputs: true }), 'browser_qa', { url: `${site.url}/gl`, viewports: [{ width: 800, height: 600 }], projectRoot: root });
    assert.ok(out.screenshots[0].startsWith('.3dx-output/browser_qa/'));
    assert.ok(fs.statSync(path.join(root, out.screenshots[0])).size > 100);
    await expectError(runnerFor(root, { allowedHosts: ['127.0.0.1'] }), 'browser_qa', { url: site.url, projectRoot: root }, 'URL_FORBIDDEN');
  });

  it('performance_analyzer_3d: measures a live WebGL loop', async () => {
    const out = await call(runnerFor(root, localPolicy), 'performance_analyzer_3d', { url: `${site.url}/gl`, durationMs: 1000, lighthouse: true, projectRoot: root });
    const m = out.metrics.measured;
    assert.ok(m.fps > 0, JSON.stringify(m));
    assert.ok(m.drawCallsPerFrame >= 0.5 && m.drawCallsPerFrame <= 2, String(m.drawCallsPerFrame));
    assert.equal(m.programs, 1);
    assert.ok(out.metrics.gl.renderer);
    assert.ok(out.suggestions.length >= 1);
    assert.ok(out.warnings.some((w: string) => /Lighthouse skipped/.test(w)));
  });
});
