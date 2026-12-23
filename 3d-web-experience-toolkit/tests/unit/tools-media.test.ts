import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { buildGlb } from '@3dx/core';
import { call, expectError, runnerFor, tmpProject } from '../helpers/index.js';

const sharp = createRequire(import.meta.url)('sharp');

async function bands(): Promise<Buffer> {
  const block = (w: number, h: number, background: string): Promise<Buffer> => sharp({ create: { width: w, height: h, channels: 3, background } }).png().toBuffer();
  return sharp({ create: { width: 400, height: 300, channels: 3, background: '#ffffff' } })
    .composite([
      { input: await block(400, 60, '#112233'), top: 0, left: 0 },
      { input: await block(400, 40, '#888888'), top: 260, left: 0 },
    ])
    .png()
    .toBuffer();
}

describe('screenshot_analyzer', () => {
  it('measures size, colours and regions; accepts data URLs; stays in the sandbox', async () => {
    const png = await bands();
    const root = tmpProject({ 'shot.png': png, 'bad.png': 'nope' });
    const r = runnerFor(root);
    const out = await call(r, 'screenshot_analyzer', { imagePath: 'shot.png', projectRoot: root });
    assert.deepEqual([out.width, out.height], [400, 300]);
    assert.equal(out.dominantColors[0], '#ffffff');
    assert.equal(out.regions.length, 3, JSON.stringify(out.regions));
    assert.ok(Math.abs(out.regions[1].y - 60) <= 3);
    const inline = await call(r, 'screenshot_analyzer', { imagePath: `data:image/png;base64,${png.toString('base64')}`, detectText: true, projectRoot: root });
    assert.equal(inline.width, 400);
    assert.ok(inline.warnings.some((w: string) => /OCR skipped/.test(w)));
    await expectError(r, 'screenshot_analyzer', { imagePath: '../shot.png', projectRoot: root }, 'PATH_FORBIDDEN');
    await expectError(r, 'screenshot_analyzer', { imagePath: 'bad.png', projectRoot: root }, 'INVALID_INPUT');
    await expectError(runnerFor(root, { limits: { maxImageBytes: 10 } }), 'screenshot_analyzer', { imagePath: 'shot.png', projectRoot: root }, 'LIMIT_EXCEEDED');
  });
});

describe('video_analyzer', () => {
  const root = tmpProject({ 'not-video.mp4': 'hello' });
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10', '-pix_fmt', 'yuv420p', path.join(root, 'clip.mp4')]);

  it('reports metadata and extracts the requested frames', async () => {
    const out = await call(runnerFor(root), 'video_analyzer', { videoPath: 'clip.mp4', frames: 3, projectRoot: root });
    assert.equal(out.durationSec, 2);
    assert.equal(out.resolution, '320x240');
    assert.equal(out.frameRate, 10);
    assert.equal(out.frameImages.length, 3);
    assert.match(out.frameImages[0], /^data:image\/jpeg;base64,/);
  });
  it('writes frames only when enabled', async () => {
    const out = await call(runnerFor(root, { writeOutputs: true }), 'video_analyzer', { videoPath: 'clip.mp4', frames: 2, projectRoot: root });
    for (const f of out.frameImages) assert.ok(fs.existsSync(path.join(root, f)), f);
  });
  it('rejects bad input and limits', async () => {
    const r = runnerFor(root);
    await expectError(r, 'video_analyzer', { videoPath: 'not-video.mp4', projectRoot: root }, 'INVALID_INPUT');
    await expectError(r, 'video_analyzer', { videoPath: 'clip.mp4', frames: 101, projectRoot: root }, 'INVALID_INPUT');
    await expectError(runnerFor(root, { limits: { maxVideoPixels: 100 } }), 'video_analyzer', { videoPath: 'clip.mp4', projectRoot: root }, 'LIMIT_EXCEEDED');
    await expectError(runnerFor(root, { ffmpegPath: '/nope/ffmpeg' }), 'video_analyzer', { videoPath: 'clip.mp4', projectRoot: root }, 'DEPENDENCY_MISSING');
  });
});

/** A stand-in for the Blender executable: checks the argv contract, writes a GLB and prints the stats line. */
function fakeBlender(): string {
  const glb = buildGlb({ asset: { version: '2.0' }, accessors: [{ count: 3000 }, { count: 600_000 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], materials: [{}] });
  const script = `#!${process.execPath}
const fs = require('fs');
const a = process.argv.slice(2);
if (!a.includes('--disable-autoexec') || a.indexOf('--disable-autoexec') > a.findIndex((x) => x.endsWith('.blend'))) process.exit(2);
const [out] = a.slice(a.indexOf('--') + 1);
fs.writeFileSync(out, Buffer.from('${glb.toString('base64')}', 'base64'));
console.log('__3DX_JSON__' + JSON.stringify({ objects: [{ name: 'Cube', polygons: 6, triangles: 12, uvLayers: 1 }], missingTextures: [{ material: 'Skin', image: 'skin.png' }], textures: [{ material: 'Skin', image: 'big.png', width: 4096, height: 4096 }], blenderVersion: 'stand-in' }));
`;
  const dir = tmpProject({ 'blender.cjs': script });
  const file = path.join(dir, 'blender.cjs');
  fs.chmodSync(file, 0o755);
  return file;
}

describe('blender_asset_assistant (stand-in executable)', { skip: process.platform === 'win32' }, () => {
  const root = tmpProject({ 'model.blend': 'BLENDER' });
  const input = { blendPath: 'model.blend', outputPath: 'out/model.glb', projectRoot: root };

  it('requires writes, and fails gracefully without Blender', async () => {
    await expectError(runnerFor(root), 'blender_asset_assistant', input, 'WRITE_NOT_ENABLED');
    const msg = await expectError(runnerFor(root, { writeOutputs: true, blenderPath: '/nope/blender' }), 'blender_asset_assistant', input, 'DEPENDENCY_MISSING');
    assert.match(msg, /not installed/);
  });
  it('exports, inspects the GLB and reports problems', async () => {
    const r = runnerFor(root, { writeOutputs: true, blenderPath: fakeBlender() });
    const out = await call(r, 'blender_asset_assistant', input);
    assert.equal(out.glbPath, 'out/model.glb');
    assert.equal(out.meshStats.triangles, 200_000);
    const text = out.warnings.join('\n');
    assert.match(text, /Texture missing for material "Skin"/);
    assert.match(text, /downscaling big\.png/);
    assert.match(text, /reducing polygons/);
    await expectError(r, 'blender_asset_assistant', input, 'PATH_FORBIDDEN');
    await expectError(r, 'blender_asset_assistant', { ...input, outputPath: '../x.glb' }, 'PATH_FORBIDDEN');
    await expectError(r, 'blender_asset_assistant', { ...input, outputPath: 'x.exe' }, 'INVALID_INPUT');
  });
});
