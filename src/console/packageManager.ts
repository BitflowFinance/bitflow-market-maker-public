import { existsSync } from 'fs';
import { dirname, join } from 'path';

// Windows cannot exec npm.cmd without a shell. Launch npm's JavaScript entry
// through Node instead, preserving argument boundaries and paths with spaces.
export const npmCommand = (
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  node: string = process.execPath,
): string[] => {
  const entry = env.npm_execpath;
  if (entry && existsSync(entry) && /npm-cli\.js$/i.test(entry)) return [node, entry, ...args];
  if (platform === 'win32') {
    const adjacent = join(dirname(node), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (existsSync(adjacent)) return [node, adjacent, ...args];
    throw new Error('npm CLI not found. Start with npm run ui using a Node installation that includes npm.');
  }
  return ['npm', ...args];
};
