import type { ToolDefinition } from '@3dx/core';
import { echoTool } from './echo.js';
import { referenceAnalyzerTool } from './reference-analyzer.js';
import { screenshotAnalyzerTool } from './screenshot-analyzer.js';
import { videoAnalyzerTool } from './video-analyzer.js';
import { sceneArchitectTool } from './scene-architect.js';
import { materialAssistantTool } from './material-lighting.js';
import { animationArchitectTool } from './animation-architect.js';
import { designIntelligenceTool } from './design-intelligence.js';
import { browserQaTool } from './browser-qa.js';
import { performanceAnalyzerTool } from './performance-analyzer.js';
import { blenderAssistantTool } from './blender-assistant.js';
import { responsiveAdapterTool } from './responsive-adapter.js';
import { errorDiagnosticTool } from './error-diagnostic.js';

export const ALL_TOOLS: ToolDefinition[] = [
  referenceAnalyzerTool,
  screenshotAnalyzerTool,
  videoAnalyzerTool,
  sceneArchitectTool,
  materialAssistantTool,
  animationArchitectTool,
  designIntelligenceTool,
  browserQaTool,
  performanceAnalyzerTool,
  blenderAssistantTool,
  responsiveAdapterTool,
  errorDiagnosticTool,
  echoTool,
];
