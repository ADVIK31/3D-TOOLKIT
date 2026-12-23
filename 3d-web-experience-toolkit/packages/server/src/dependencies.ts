import * as fs from 'node:fs';
import { findExecutable, type ToolkitConfig } from '@3dx/core';
import { tryImport } from './lib/browser.js';

export interface DependencyStatus {
  name: string;
  kind: 'package' | 'binary';
  available: boolean;
  usedBy: string[];
  hint?: string;
}

/** Reports which optional software is usable on this machine. */
export async function detectDependencies(config: ToolkitConfig): Promise<DependencyStatus[]> {
  const pkg = async (name: string, usedBy: string[]): Promise<DependencyStatus> => {
    const available = (await tryImport(name)) !== null;
    return { name, kind: 'package', available, usedBy, ...(available ? {} : { hint: `npm install ${name}` }) };
  };
  const bin = (name: string, override: string | undefined, usedBy: string[], hint: string): DependencyStatus => {
    const available = findExecutable(override ?? name) !== null;
    return { name, kind: 'binary', available, usedBy, ...(available ? {} : { hint }) };
  };
  let chromium = false;
  const pw = await tryImport('playwright');
  if (pw) {
    try {
      chromium = fs.existsSync(config.chromiumPath ?? (pw.chromium ?? pw.default.chromium).executablePath());
    } catch {
      chromium = false;
    }
  }
  return [
    await pkg('playwright', ['reference_analyzer', 'browser_qa', 'performance_analyzer_3d']),
    { name: 'chromium', kind: 'binary', available: chromium, usedBy: ['reference_analyzer', 'browser_qa', 'performance_analyzer_3d'], ...(chromium ? {} : { hint: 'npx playwright install chromium' }) },
    await pkg('sharp', ['screenshot_analyzer', 'responsive_3d_adapter']),
    await pkg('typescript', ['scene_architect']),
    await pkg('tesseract.js', ['screenshot_analyzer (OCR)']),
    await pkg('axe-core', ['browser_qa']),
    await pkg('lighthouse', ['performance_analyzer_3d']),
    bin('ffmpeg', config.ffmpegPath, ['video_analyzer'], 'Install FFmpeg or set FFMPEG_PATH'),
    bin('ffprobe', config.ffprobePath, ['video_analyzer'], 'Install FFmpeg or set FFPROBE_PATH'),
    bin('blender', config.blenderPath, ['blender_asset_assistant'], 'Install Blender or set BLENDER_PATH'),
  ];
}
