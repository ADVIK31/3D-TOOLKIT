/** Stub for future connectors. For now it only produces the launch configuration MCP clients need for stdio. */
export type McpClient = 'vscode' | 'claude-desktop' | 'claude-code';
export const MCP_CLIENTS: McpClient[] = ['vscode', 'claude-desktop', 'claude-code'];

const NAME = '3d-web-toolkit';

export function mcpClientConfig(client: McpClient, serverScript: string, serverArgs: string[] = []): string {
  const args = [serverScript, ...serverArgs];
  switch (client) {
    case 'vscode': // .vscode/mcp.json
      return JSON.stringify({ servers: { [NAME]: { type: 'stdio', command: 'node', args } } }, null, 2);
    case 'claude-desktop': // claude_desktop_config.json
      return JSON.stringify({ mcpServers: { [NAME]: { command: 'node', args } } }, null, 2);
    case 'claude-code':
      return `claude mcp add ${NAME} -- node ${args.map((a) => (/^[\w./:=@-]+$/.test(a) ? a : JSON.stringify(a))).join(' ')}`;
  }
}
