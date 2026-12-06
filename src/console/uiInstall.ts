import { existsSync } from 'fs';
import { join } from 'path';

// `npm install` rewrites ui/package-lock.json (npm 10 and 11 both flip a
// `"dev": true` entry to `"devOptional": true`), which leaves a tracked file
// modified after the first `npm run ui`. The upgrade path in the README is
// `git pull`, and git refuses to pull over that change as soon as upstream
// touches the lockfile. `npm ci` installs exactly what the lockfile pins and
// never writes it, so the checkout stays clean. A checkout without a lockfile
// still needs `npm install` to create one.
export const uiInstallArgs = (root: string): string[] => {
  const verb = existsSync(join(root, 'ui', 'package-lock.json')) ? 'ci' : 'install';
  return [verb, '--prefix', 'ui', '--no-audit', '--no-fund'];
};
