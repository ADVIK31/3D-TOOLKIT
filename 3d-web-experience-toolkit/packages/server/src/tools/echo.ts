import { defineTool } from '@3dx/core';

export const echoTool = defineTool<{ message: string }, { message: string }>({
  name: 'echo',
  title: 'Echo (diagnostic)',
  description:
    'Diagnostic round-trip: returns the message unchanged. Use it to verify the server/CLI wiring. Does not touch the filesystem, network, or any optional dependency.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string', maxLength: 10_000 } },
    required: ['message'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  deterministic: true,
  dependencies: [],
  writes: false,
  async handler(input) {
    return { message: input.message };
  },
});
