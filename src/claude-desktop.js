import fs from 'node:fs/promises';
import path from 'node:path';

// The Claude desktop app passes these to every MCP server it starts.
export function claudeSession(env = process.env) {
  if (env.CLAUDE_CODE_ENTRYPOINT !== 'claude-desktop') return null;
  return { sessionId: env.CLAUDE_CODE_HOST_SESSION_ID, accountId: env.CLAUDE_CODE_ACCOUNT_UUID, organizationId: env.CLAUDE_CODE_ORGANIZATION_UUID };
}

// A pop-out window's title is its session's title, which the app stores here.
export async function claudeSessionTitle({ sessionId, accountId, organizationId }) {
  const file = path.join(process.env.LOCALAPPDATA, 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'claude-code-sessions', accountId, organizationId, `${sessionId}.json`);
  return JSON.parse(await fs.readFile(file, 'utf8')).title;
}
