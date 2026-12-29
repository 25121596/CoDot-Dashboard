import fs from 'node:fs';
import path from 'node:path';

const glob = /[?*]/;
const extended = /[{\[]|[!@+?*]\(/;
const windows = name => /^[A-Za-z]:[\\/]|^[\\/]{2}/.test(name);

export function normalizeScopePath(value) {
  const name = String(value || '').trim().replace(/\\/g,'/').replace(/^\.\//,'');
  const clean = name === '/' ? name : name.replace(/\/+$/, '');
  return process.platform === 'win32' || windows(name) ? clean.toLowerCase() : clean;
}

// A queued task may be waiting for hours. A path alone does not identify
// its directory if the root was replaced or a junction was retargeted.
export function workspaceIdentity(root) {
  try {
    const real = fs.realpathSync.native(root);
    const stat = fs.statSync(real,{bigint:true});
    if (stat.isDirectory()) return {real,dev:String(stat.dev),ino:String(stat.ino)};
  } catch { /* A missing or inaccessible workspace is never dispatchable. */ }
  return null;
}

export function sameWorkspace(bound, current) {
  return !!current && (!bound || (bound.dev === current.dev && bound.ino === current.ino &&
    normalizeScopePath(bound.real) === normalizeScopePath(current.real)));
}

// Both sides may be directory trees. Stop at the first undecidable component
// for recursive or extended globs, never at a partial filename ("sales-").
export function pathsOverlap(left, right) {
  if (!left || !right) return false;
  return normalizedOverlap(normalizeScopePath(left),normalizeScopePath(right));
}

const hasPattern = value => glob.test(value) || extended.test(value);

export function normalizedOverlap(left, right) {
  if (left === right || left === '.' || right === '.' || left === '*' || right === '*') return true;
  if (!hasPattern(left) && !hasPattern(right)) {
    return left.startsWith(right === '/' ? '/' : right+'/') || right.startsWith(left === '/' ? '/' : left+'/');
  }
  const a = left.split('/');
  const b = right.split('/');
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (x === '**' || y === '**') return true;
    if (x === y) continue;
    if (extended.test(x) || extended.test(y)) return true;
    if (!x || !y) return i === 1 && (left === '/' || right === '/');
    if (glob.test(x) && glob.test(y)) {
      // Two globs with incompatible literal prefixes or suffixes are disjoint.
      const [ax, ay] = [x, y].map(s => s.split(glob));
      if (!ax[0].startsWith(ay[0]) && !ay[0].startsWith(ax[0])) return false;
      if (!ax.at(-1).endsWith(ay.at(-1)) && !ay.at(-1).endsWith(ax.at(-1))) return false;
    } else if (glob.test(x)) {
      if (!path.matchesGlob(y,x)) return false;
    } else if (!glob.test(y) || !path.matchesGlob(x,y)) return false;
  }
  return true;
}

// Resolve an existing directory alias even when the output does not yet
// exist. Cache only for the current scheduling / inspection pass.
function physicalPrefix(file, cache) {
  const missing = [];
  while (!cache.has(file)) {
    try { cache.set(file,fs.realpathSync.native(file)); }
    catch {
      const parent = path.dirname(file);
      if (parent === file) cache.set(file,file);
      else { missing.push(file); file = parent; }
    }
  }
  let real = cache.get(file);
  while (missing.length) {
    const child = missing.pop();
    real = path.join(real,path.basename(child));
    cache.set(child,real);
  }
  return real;
}

export function writeScope(task, cache = new Map()) {
  const unique = new Map();
  // Also protect the file behind a concrete name if another workspace uses
  // a hard link. Keep the path lock when the file is removed or replaced.
  const remember = entry => unique.set(JSON.stringify([entry.normalized,entry.file_id]),entry);
  for (const entry of task.dispatched_scope || []) remember(entry);
  const names = [...(task.track_outputs || []), ...(task.allowed_paths || [])];
  // A running process can keep the original directory open if its alias
  // changes. Hold both names until the writer has actually stopped.
  const roots = new Set([task.resolved_workspace_root,task.workspace_root].filter(Boolean));
  for (const root of roots) {
    const api = windows(root) ? path.win32 : path;
    for (const name of names) {
      const parts = name.split(/[\\/]/);
      const pattern = hasPattern(name) ? parts.findIndex(s => hasPattern(s)) : -1;
      const prefix = api.resolve(root, parts.slice(0,pattern < 0 ? parts.length : pattern).join(api.sep));
      const real = api === path ? physicalPrefix(prefix,cache) : prefix;
      const suffix = pattern < 0 ? '' : parts.slice(pattern).join(api.sep);
      const withPattern = base => normalizeScopePath(suffix ? api.join(base,suffix) : base);
      const normalized = withPattern(real);
      const entry = {path:name,normalized};
      if (pattern < 0 && api === path) {
        const key = 'file:'+real;
        if (!cache.has(key)) {
          let id;
          try {
            const stat = fs.statSync(real,{bigint:true,throwIfNoEntry:false});
            if (stat?.isFile() && stat.ino) id = String(stat.dev)+':'+stat.ino;
          } catch { /* Path locks still apply to inaccessible files. */ }
          cache.set(key,id);
        }
        if (cache.get(key)) entry.file_id=cache.get(key);
      }
      remember(entry);
      // A wildcard can match the junction name itself. Its target can have
      // a different depth, so comparing only real paths loses that match.
      const declared = withPattern(prefix);
      if (declared === normalized) continue;
      remember({...entry,normalized:declared});
      // Resolve one literal prefix at a time, without enumerating a workspace.
      // For out -> archive and archive/current -> archive/year/month,
      // out/current/x must also conflict with archive/*/x.
      for (let dir=api.dirname(prefix); dir!==api.dirname(dir); dir=api.dirname(dir)) {
        const parent=physicalPrefix(dir,cache);
        if (parent===dir) break;
        const intermediate=api.join(parent,api.relative(dir,prefix));
        remember({...entry,normalized:withPattern(intermediate)});
      }
    }
  }
  return [...unique.values()];
}

export const entriesOverlap = (a,b) =>
  (!!a.file_id && a.file_id === b.file_id) || normalizedOverlap(a.normalized,b.normalized);
export const scopesOverlap = (a,b) => a.some(x => b.some(y => entriesOverlap(x,y)));
