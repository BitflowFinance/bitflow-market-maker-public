import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

interface UiPackage {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

// A `ui/node_modules` directory is not proof of a usable tree. An interrupted
// first install (Ctrl-C, a dropped connection, a killed terminal) leaves one
// half written, and a pull that adds a ui dependency leaves it stale. Both were
// skipped forever because the directory existed, so the page could never start
// again without deleting it by hand. Compare the declared dependencies instead.
export const missingUiDeps = (root: string): string[] => {
  const pkgPath = join(root, 'ui', 'package.json');
  if (!existsSync(pkgPath)) return [];
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as UiPackage;
  const names = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
  return names.filter((name) => !existsSync(join(root, 'ui', 'node_modules', name)));
};

const APP_SHELL = '<div id="root">';
const BUILD_ERROR = 'the page returned a build error instead of the app';
const BUILD_ERROR_RE = /<title>\s*error\s*<\/title>/i;

// Vite answers every path with 200: the app shell or transformed module when the
// graph compiles, an HTML document titled "Error" when it does not. A health
// check against /api/fleet hits the API and passes on both, which is how a page
// nobody could load still reported as running.
export const pageProblem = (body: string): string | null => {
  if (body.includes(APP_SHELL)) return null;
  if (BUILD_ERROR_RE.test(body)) return BUILD_ERROR;
  return body.trim() ? 'the page returned an unexpected document' : 'the page returned an empty body';
};

// The shell alone proves nothing: the entry module is where a broken ui/
// dependency surfaces, and it comes back as a 200 with that same error document.
export const entryProblem = (body: string): string | null => {
  if (BUILD_ERROR_RE.test(body)) return BUILD_ERROR;
  if (/^\s*</.test(body)) return 'the page entry did not compile into JavaScript';
  return body.trim() ? null : 'the page entry came back empty';
};

// Every <script src> in the served page except Vite's own client, i.e. the app's
// entry modules (the dev server injects /@vite/client and the refresh preamble).
export const entryScripts = (html: string): string[] => {
  const found: string[] = [];
  const re = /<script[^>]+src="([^"]+)"/gi;
  let match = re.exec(html);
  while (match) {
    const src = match[1];
    if (!src.startsWith('/@') && !/^https?:/i.test(src)) found.push(src);
    match = re.exec(html);
  }
  return found;
};
