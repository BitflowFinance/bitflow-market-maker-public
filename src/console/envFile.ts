import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { userInfo } from 'os';
import { dirname, isAbsolute, resolve, sep } from 'path';

export const readEnv = (text: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
};

/** Replace listed keys in place and append any that were missing. Comments stay. */
export const upsertEnv = (text: string, updates: Record<string, string>): string => {
  const seen = new Set<string>();
  const next = text.split('\n').map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return line;
    const key = trimmed.slice(0, eq).trim();
    if (!(key in updates)) return line;
    seen.add(key);
    return `${key}=${updates[key]}`;
  });
  for (const key of Object.keys(updates)) {
    if (!seen.has(key)) next.push(`${key}=${updates[key]}`);
  }
  const body = next.join('\n');
  return body.endsWith('\n') ? body : `${body}\n`;
};

export const readEnvFile = (file: string): Record<string, string> => {
  if (!existsSync(file)) return {};
  return readEnv(readFileSync(file, 'utf8'));
};

// Windows ignores POSIX mode bits: chmod only toggles the read-only flag, so a
// key file there keeps whatever read access the directory ACL grants. Replace
// the inherited ACL with explicit grants for this account, SYSTEM and
// Administrators (both can take ownership anyway), matching the 0600 intent.
// Without this, `npm test` fails on Windows and the "readable only by your
// user" promise in SECURITY.md is false on a shared machine.
const restrictWindowsAcl = (file: string): void => {
  const user = process.env.USERNAME || userInfo().username;
  const domain = process.env.USERDOMAIN;
  const account = domain ? `${domain}\\${user}` : user;
  try {
    execFileSync(
      'icacls',
      [
        file,
        '/inheritance:r',
        '/grant:r',
        `${account}:F`,
        '/grant:r',
        '*S-1-5-18:F',
        '/grant:r',
        '*S-1-5-32-544:F',
      ],
      { stdio: 'ignore', windowsHide: true },
    );
  } catch (err) {
    throw new Error(
      `could not restrict ${file} to ${account}; move the repo to an NTFS drive: ${(err as Error).message}`,
    );
  }
};

const restrictToUser = (file: string): void => {
  if (process.platform === 'win32') restrictWindowsAcl(file);
  else chmodSync(file, 0o600);
};

// Env files hold SIGNER_KEY. `mode` only applies when the file is created, so
// restrict as well to tighten a file that already existed with looser access.
export const writeSecretFile = (file: string, text: string): void => {
  writeFileSync(file, text, { mode: 0o600 });
  restrictToUser(file);
};

export const tightenSecretFile = (file: string): void => {
  if (existsSync(file)) restrictToUser(file);
};

export const writeEnvUpdates = (file: string, updates: Record<string, string>): void => {
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  writeSecretFile(file, upsertEnv(current, updates));
};

/** Resolve a repo-relative path and refuse anything that leaves the repo. */
export const insideRoot = (root: string, file: string): string => {
  const base = resolve(root);
  const abs = resolve(base, file);
  if (abs !== base && !abs.startsWith(base + sep)) {
    throw new Error('That path is outside this repo.');
  }
  if (isAbsolute(file) && !file.startsWith(base + sep) && file !== base) {
    throw new Error('That path is outside this repo.');
  }
  return abs;
};

export const touchFile = (file: string): void => {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${new Date().toISOString()}\n`);
};

export const removeFile = (file: string): void => {
  if (existsSync(file)) rmSync(file);
};
