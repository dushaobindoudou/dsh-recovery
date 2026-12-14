/**
 * Locate the two roots this tool reconciles: the global dsh install and the
 * profile the current process booted.
 *
 * Both are discovered from the running process rather than configured, so the
 * command works in any profile without setup. Every strategy is best-effort and
 * returns null instead of throwing, letting the caller report a clear reason.
 *
 * @module paths
 */

import { realpathSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Read a manifest, or null when absent/unparsable. */
function manifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** Walk up from `start`, returning the first dir whose manifest matches. */
function walkUp(start, predicate, limit = 8) {
  let dir = start;
  for (let i = 0; i < limit; i += 1) {
    const pkg = manifest(dir);
    if (pkg !== null && predicate(pkg)) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Does this manifest describe the global dsh package? */
function isGlobalDsh(pkg) {
  return pkg !== null && typeof pkg === 'object' && pkg.name === '@deepseek-ai/dsh';
}

/** The dsh package under one npm prefix, or null. */
function installUnderPrefix(prefix) {
  if (typeof prefix !== 'string' || prefix.length === 0) return null;
  const candidate = join(prefix, 'lib', 'node_modules', '@deepseek-ai', 'dsh');
  return isGlobalDsh(manifest(candidate)) ? candidate : null;
}

/** The install reached by walking up from a `dsh` executable on PATH. */
function installFromPath(env) {
  const path = typeof env.PATH === 'string' ? env.PATH : '';
  for (const dir of path.split(':')) {
    if (dir.length === 0) continue;
    const bin = join(dir, 'dsh');
    try {
      if (!existsSync(bin)) continue;
      const found = walkUp(dirname(realpathSync(bin)), isGlobalDsh);
      if (found !== null) return found;
    } catch {
      // unreadable/PATH entry that is not a file: keep looking
    }
  }
  return null;
}

/**
 * npm prefixes this machine plausibly installs global packages into, most
 * specific first. `npm_config_prefix` is what npm itself exports to lifecycle
 * scripts, so a globally installed dsh reports its own prefix there.
 */
function prefixCandidates(env, execPath) {
  const list = [];
  try {
    // The interpreter lives at `<prefix>/bin/node` for nvm and standard installs.
    list.push(dirname(dirname(realpathSync(execPath))));
  } catch {
    // no usable interpreter path
  }
  list.push(env.npm_config_prefix, env.NPM_CONFIG_PREFIX);
  const home = typeof env.HOME === 'string' ? env.HOME : '';
  if (home.length > 0) list.push(join(home, '.local'), join(home, '.npm-global'));
  list.push('/usr/local', '/opt/homebrew', '/usr');
  return list.filter((prefix) => typeof prefix === 'string' && prefix.length > 0);
}

/** Node versions under `~/.nvm`, each of which is an npm prefix. */
function versionManagerPrefixes(env) {
  const home = typeof env.HOME === 'string' ? env.HOME : '';
  if (home.length === 0) return [];
  const versionsDir = join(home, '.nvm', 'versions', 'node');
  try {
    return readdirSync(versionsDir).map((version) => join(versionsDir, version));
  } catch {
    return [];
  }
}

/**
 * The `@deepseek-ai/dsh` package directory.
 *
 * A dsh install moves whenever the Node distribution or npm prefix changes —
 * nvm → `~/.local`, a Homebrew prefix, a version-manager switch — and a single
 * hard-coded guess goes stale silently, leaving the standalone CLI unable to
 * diagnose anything. So the search follows where npm actually puts global
 * packages, cheapest and most specific first:
 *
 *  1. `DSH_GLOBAL_ROOT` (tests, unusual layouts);
 *  2. the booted `dsh` bin (`process.argv[1]`), walked up;
 *  3. the interpreter's own prefix;
 *  4. a `dsh` executable on `PATH`, walked up through its real path;
 *  5. the conventional npm prefixes for this machine;
 *  6. every Node version under `~/.nvm`.
 */
export function resolveGlobalRoot(env = process.env, argv = process.argv, execPath = process.execPath) {
  if (env.DSH_GLOBAL_ROOT) return resolve(env.DSH_GLOBAL_ROOT);

  // Inside a booted dsh, argv[1] is the dsh bin; its real path sits in the install.
  const entry = argv[1];
  if (typeof entry === 'string' && entry.length > 0) {
    try {
      const found = walkUp(dirname(realpathSync(entry)), isGlobalDsh);
      if (found !== null) return found;
    } catch {
      // not a readable path: fall through to the remaining strategies
    }
  }

  // Standalone CLI: argv[1] is this script, not dsh. The interpreter's prefix
  // still points at the install that hosts node, which covers nvm and standard
  // prefixes; the rest of the list covers a dsh installed by another Node than
  // the one running this command.
  const fromPath = installFromPath(env);
  if (fromPath !== null) return fromPath;
  for (const prefix of [...prefixCandidates(env, execPath), ...versionManagerPrefixes(env)]) {
    const found = installUnderPrefix(prefix);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The profile directory of the running process.
 *
 * This module is loaded from inside the profile's `node_modules`, so walking up
 * from its own location reaches the profile root — the directory whose manifest
 * carries a `dsh.profile` field.
 */
export function resolveProfileRoot(fromUrl = import.meta.url, env = process.env, argv = process.argv) {
  if (env.DSH_PROFILE_ROOT) return resolve(env.DSH_PROFILE_ROOT);

  // Normal install: this module sits inside the profile's node_modules, so the
  // profile root is an ancestor.
  try {
    const found = walkUp(dirname(fileURLToPath(fromUrl)), (pkg) => pkg?.dsh?.profile !== undefined, 10);
    if (found !== null) return found;
  } catch {
    // fall through to argv
  }

  // Development install: the package is symlinked in from elsewhere, so
  // `import.meta.url` resolves outside the profile entirely. The booted profile
  // is still knowable from the command line — `dsh --profile <name>` or the
  // `dsh <alias>` subcommand form.
  return profileFromArgv(argv, resolveDshHome(env));
}

/** Derive the booted profile directory from the dsh command line. */
export function profileFromArgv(argv, dshHome) {
  const asProfile = (candidate) => {
    if (typeof candidate !== 'string' || candidate.length === 0) return null;
    const dir = join(dshHome, 'profiles', candidate);
    return existsSync(join(dir, 'package.json')) ? dir : null;
  };

  const flag = argv.indexOf('--profile');
  if (flag >= 0) return asProfile(argv[flag + 1]);

  // Only the FIRST positional is a profile alias (`dsh web --port 0`); anything
  // after it belongs to that profile's own app.
  for (const arg of argv.slice(2)) {
    if (arg.startsWith('-')) continue;
    return asProfile(arg);
  }
  return null;
}

/** Timestamped backup dir for one repair run, inside the profile. */
export function backupDirFor(profileRoot, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return join(profileRoot, '.dsh-doctor-backup', stamp);
}

/** Most recent backup dir, or null when none exists. */
export function latestBackup(profileRoot) {
  const root = join(profileRoot, '.dsh-doctor-backup');
  if (!existsSync(root)) return null;
  let entries;
  try {
    entries = readdirSync(root).sort();
  } catch {
    return null;
  }
  const last = entries[entries.length - 1];
  return last === undefined ? null : join(root, last);
}

/** The dsh home directory holding `settings.yaml` and `profiles/`. */
export function resolveDshHome(env = process.env) {
  if (env.DSH_HOME) return resolve(env.DSH_HOME);
  return join(env.HOME ?? process.cwd(), '.dsh');
}
