import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import { entryProblem, entryScripts, missingUiDeps, pageProblem } from '../src/console/uiDeps';

const makeRoot = (pkg: unknown, installed: string[]): string => {
  const root = mkdtempSync(join(tmpdir(), 'mm-ui-deps-'));
  mkdirSync(join(root, 'ui'), { recursive: true });
  writeFileSync(join(root, 'ui', 'package.json'), JSON.stringify(pkg));
  for (const name of installed) mkdirSync(join(root, 'ui', 'node_modules', name), { recursive: true });
  return root;
};

const PKG = {
  dependencies: { react: '^18.3.1', viem: '2.57.7' },
  devDependencies: { vite: '^6.0.7', '@vitejs/plugin-react': '^4.3.4' },
};

describe('missingUiDeps', () => {
  it('reports nothing when every declared dependency is installed', () => {
    expect(missingUiDeps(makeRoot(PKG, ['react', 'viem', 'vite', '@vitejs/plugin-react']))).toEqual([]);
  });

  it('reports a dependency added since the last install', () => {
    expect(missingUiDeps(makeRoot(PKG, ['react', 'vite', '@vitejs/plugin-react']))).toEqual(['viem']);
  });

  it('treats a missing node_modules as every dependency missing', () => {
    expect(missingUiDeps(makeRoot(PKG, []))).toEqual(['react', 'viem', 'vite', '@vitejs/plugin-react']);
  });

  it('does nothing when there is no ui/ tree at all', () => {
    expect(missingUiDeps(mkdtempSync(join(tmpdir(), 'mm-no-ui-')))).toEqual([]);
  });
});

describe('pageProblem', () => {
  it('accepts the app shell', () => {
    expect(pageProblem('<!doctype html><html><body><div id="root"></div></body></html>')).toBeNull();
  });

  it('flags the Vite error document that also answers 200', () => {
    const body = '<!DOCTYPE html><html><head><title>Error</title></head><body>Cannot find module</body></html>';
    expect(pageProblem(body)).toBe('the page returned a build error instead of the app');
  });

  it('flags an empty or foreign answer', () => {
    expect(pageProblem('')).toBe('the page returned an empty body');
    expect(pageProblem('<html><title>Something else</title></html>')).toBe('the page returned an unexpected document');
  });
});

describe('entryProblem', () => {
  it('accepts transformed JavaScript', () => {
    expect(entryProblem('import __vite__cjsImport0 from "/node_modules/.vite/deps/react.js";')).toBeNull();
  });

  it('flags the error document Vite serves for a module that will not transform', () => {
    expect(entryProblem('<!DOCTYPE html><html><head><title>Error</title></head></html>')).toBe(
      'the page returned a build error instead of the app',
    );
  });

  it('flags a 404 page served in place of the module', () => {
    expect(entryProblem('<!doctype html><html><body>Not found</body></html>')).toBe(
      'the page entry did not compile into JavaScript',
    );
  });
});

describe('entryScripts', () => {
  it('finds the app module and skips the Vite client and refresh preamble', () => {
    const html =
      '<head><script type="module">import { injectIntoGlobalHook } from "/@react-refresh";</script>' +
      '<script type="module" src="/@vite/client"></script></head>' +
      '<body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>';
    expect(entryScripts(html)).toEqual(['/src/main.tsx']);
  });

  it('returns no entries when the page has no app script', () => {
    expect(entryScripts('<body><div id="root"></div></body>')).toEqual([]);
  });
});
