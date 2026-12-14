/**
 * Check: broken profile mount paths — dangling `link:`/`file:` dependency
 * targets, dangling node_modules symlinks, and patch bundle rows whose package
 * cannot be resolved.
 *
 * This is the failure class a project/workspace move leaves behind: the
 * profile's package.json still points at the old checkout (`link:`/`file:`),
 * hand-planted node_modules symlinks still point at the old paths, and every
 * one of them breaks a different stage of the boot — bundle resolution fails
 * first, then loader insert entries fail with ERR_MODULE_NOT_FOUND. Before
 * this check existed, `status` reported "No problems found" (exit 0) on a
 * profile that could not start at all.
 *
 * Report-only by design: repairing needs to know where the project moved to,
 * which no check can guess. The findings name every broken path so the fix is
 * a mechanical edit.
 *
 * @module checks/broken-links
 */

import { existsSync, readdirSync, readFileSync, readlinkSync, lstatSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import YAML from 'yaml';

/** `link:` / `file:` spec prefix → on-disk target of a profile dependency. */
function depTarget(profileRoot, spec) {
  if (typeof spec !== 'string') return undefined;
  const m = /^(?:link|file):(.+)$/.exec(spec);
  if (m === null) return undefined;
  const raw = m[1];
  return isAbsolute(raw) ? raw : resolve(profileRoot, raw);
}

/**
 * Names of patch rows (`name: pkg`) this profile mounts, read the way the
 * Loader reads them: only the top-level patch entries and the rows inside a
 * top-level `insert:` block. Anything deeper — a model definition's
 * `{ id, name }` inside a row's `config`, a locale key — is configuration,
 * never a module to resolve, so it must not be collected (the naive
 * "every object with a name key" walk used to flag every configured model
 * name as a broken mount).
 */
function patchBundleNames(profileRoot) {
  const patchPath = join(profileRoot, 'cordis.patch.yml');
  if (!existsSync(patchPath)) return [];
  let doc;
  try {
    doc = YAML.parse(readFileSync(patchPath, 'utf8'));
  } catch {
    return [];
  }
  const names = [];
  const collectRow = (row) => {
    if (row !== null && typeof row === 'object' && !Array.isArray(row)
        && typeof row.name === 'string' && row.name.length > 0) {
      names.push(row.name);
    }
  };
  if (Array.isArray(doc)) {
    for (const entry of doc) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (Array.isArray(entry.insert)) {
        for (const row of entry.insert) collectRow(row);
        continue;
      }
      collectRow(entry);
    }
  }
  return [...new Set(names)];
}

/** A row package is resolvable when it lives in the profile OR the global install. */
function resolvableFrom(env, name) {
  if (existsSync(join(env.profileRoot, 'node_modules', name, 'package.json'))) return true;
  return typeof env.globalRoot === 'string'
    && existsSync(join(env.globalRoot, 'node_modules', name, 'package.json'));
}

/**
 * Names of dangling symlinks in one `node_modules`, including one scoped level
 * (`@scope/name`), which is where most of a shared layer lives.
 */
function danglingLinksIn(dir) {
  const found = [];
  const inspect = (entryDir, prefix) => {
    let entries;
    try {
      entries = readdirSync(entryDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const entryPath = join(entryDir, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = readlinkSync(entryPath);
        } catch {
          continue;
        }
        if (!existsSync(isAbsolute(target) ? target : resolve(entryDir, target))) found.push(prefix + entry.name);
        continue;
      }
      if (entry.isDirectory() && entry.name.startsWith('@')) inspect(entryPath, `${entry.name}/`);
    }
  };
  inspect(dir, '');
  return found;
}

export const brokenLinks = {
  id: 'broken-links',
  title: 'Broken profile mount paths (dangling link:/file: targets and symlinks)',
  severity: 'critical',
  // The repair needs the new location of each moved project; guessing would
  // point the profile at the wrong tree. Report-only, so `fix` never runs.
  fixable: false,

  detect(env) {
    const { profileRoot } = env;
    const findings = [];
    const detail = [];

    // 1. profile package.json link:/file: dependencies pointing at missing paths.
    const pkgPath = join(profileRoot, 'package.json');
    if (existsSync(pkgPath)) {
      let deps;
      try {
        deps = JSON.parse(readFileSync(pkgPath, 'utf8'))?.dependencies;
      } catch {
        deps = undefined;
      }
      if (deps !== null && typeof deps === 'object') {
        for (const [name, spec] of Object.entries(deps)) {
          const target = depTarget(profileRoot, spec);
          if (target !== undefined && !existsSync(target)) {
            findings.push({ kind: 'dep-path', name, spec, target });
            detail.push(`dependency "${name}" (${spec}) points at missing path ${target} — bundle resolution fails before anything boots`);
          }
        }
      }
    }

    // 2. node_modules entries (symlinks resolve their whole chain, so stale
    //    .dsh-module-fallback hops are caught here too).
    const nmDir = join(profileRoot, 'node_modules');
    if (existsSync(nmDir)) {
      for (const entry of readdirSync(nmDir)) {
        const entryPath = join(nmDir, entry);
        let linkTarget;
        try {
          if (!lstatSync(entryPath).isSymbolicLink()) continue;
          linkTarget = readlinkSync(entryPath);
        } catch {
          continue;
        }
        const resolved = isAbsolute(linkTarget) ? linkTarget : resolve(nmDir, linkTarget);
        if (!existsSync(resolved)) {
          findings.push({ kind: 'dangling-symlink', name: entry, target: resolved });
          detail.push(`node_modules/${entry} → ${resolved} is a dangling symlink — an insert/loader row importing it fails with ERR_MODULE_NOT_FOUND`);
        }
      }
    }

    // 2b. The shared layer ABOVE the profile — `<dshHome>/profiles/node_modules`
    //     — carries the names a profile row resolves when the profile itself
    //     does not ship that package. Reinstalling dsh elsewhere (nvm → ~/.local,
    //     a different npm prefix) repoints the host but leaves every link here
    //     aimed at the old tree, and the scan above cannot see it: those links
    //     live one directory higher. Advisory, not a mount failure — a dangling
    //     entry breaks resolution for that name alone, not the boot.
    if (typeof env.dshHome === 'string' && env.dshHome.length > 0) {
      const shared = join(env.dshHome, 'profiles', 'node_modules');
      const dangling = danglingLinksIn(shared);
      if (dangling.length > 0) {
        const sample = dangling.slice(0, 3).join(', ');
        detail.push(`${dangling.length} symlink(s) under ${shared} point outside the current dsh install (e.g. ${sample}) — profile-level resolution of those names fails; repoint them at the install that now hosts dsh`);
      }
    }

    // 3. cordis.patch.yml rows whose package resolves from neither the
    //    profile nor the global dsh install. Shipped `@deepseek-ai/*` rows in
    //    a hand-written profile patch resolve from the global install by
    //    design (dsh ≥0.2 ships them beside the host), so a global hit is a
    //    healthy mount, not a broken one.
    for (const name of patchBundleNames(profileRoot)) {
      if (!resolvableFrom(env, name)) {
        findings.push({ kind: 'bundle-unresolvable', name });
        detail.push(`patch row "name: ${name}" resolves from neither the profile nor the global dsh install (no node_modules/${name}/package.json on either side) — the loader import fails`);
      }
    }

    const ok = findings.length === 0;
    return {
      ok,
      summary: ok
        ? 'no dangling link:/file: targets, node_modules symlinks, or unresolvable patch rows'
        : `${findings.length} broken mount path(s) — the next dsh start fails until they are fixed`,
      detail,
      findings,
    };
  },
};
