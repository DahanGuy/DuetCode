import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

/** Finds the user's own Claude Code install. */
export function findClaude(explicit?: string): string {
  const windows = process.platform === 'win32';
  const candidates = explicit
    ? [resolve(explicit)]
    : [
        ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, windows ? 'claude.exe' : 'claude')),
        join(homedir(), '.local', 'bin', windows ? 'claude.exe' : 'claude'),
      ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return realpathSync(candidate);
    } catch { /* keep looking */ }
  }
  throw new Error('Claude Code was not found. Install it (https://code.claude.com/docs) or pass --claude <path>.');
}

export function claudeVersion(path: string): string {
  const [file, args] = path.endsWith('.js') ? [process.execPath, [path, '--version']] : [path, ['--version']];
  return execFileSync(file, args, { encoding: 'utf8', timeout: 15_000 }).trim();
}

/** First version that takes settings over stdin, which DuetCode relies on. */
export const MIN_CLAUDE = '2.1.327';

export function isSupported(version: string): boolean {
  const have = version.match(/\d+/g)?.map(Number) ?? [];
  const need = MIN_CLAUDE.split('.').map(Number);
  for (let i = 0; i < need.length; i++) if ((have[i] ?? 0) !== need[i]) return (have[i] ?? 0) > need[i];
  return true;
}

export function expandPath(path: string): string {
  return path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
}

/** Resolves a folder that must already exist. DuetCode never creates one. */
export function existingFolder(input: string): string {
  const path = expandPath(input.trim());
  if (!isAbsolute(path)) throw new Error(`"${input}" is not an absolute path. Ask the user for the full path.`);
  let isDirectory = false;
  try {
    isDirectory = statSync(path).isDirectory();
  } catch { /* reported below */ }
  if (!isDirectory) throw new Error(`The folder "${path}" does not exist. DuetCode cannot create folders; ask the user for an existing one.`);
  return realpathSync.native(path); // also spells out Windows short names, which Claude Code would take for another folder
}

/** Whether the user accepted Claude Code's trust prompt for this folder or a parent of it. */
export function isTrusted(folder: string): boolean {
  try {
    const config = process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : join(homedir(), '.claude.json');
    const projects = JSON.parse(readFileSync(config, 'utf8')).projects ?? {};
    for (let dir = folder; ; dir = dirname(dir)) {
      // On Windows, Claude Code stores the paths with forward slashes.
      if ([dir, dir.replaceAll('\\', '/')].some((key) => projects[key]?.hasTrustDialogAccepted)) return true;
      if (dir === dirname(dir)) return false;
    }
  } catch {
    return false;
  }
}
