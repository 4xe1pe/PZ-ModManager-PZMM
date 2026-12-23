'use strict';
/*
 * Instance switching for Project Zomboid.
 *
 * How PZ finds local mods: it scans <user dir>\Zomboid\mods (plus subscribed Workshop items).
 * The game has no setting for "use another mods folder" short of -cachedir (which would also
 * relocate saves, options and server configs), so each instance keeps its mods in its own
 * folder and Zomboid\mods is turned into a directory junction (symlink) pointing at the
 * selected instance's "mods" folder. The game then reads that instance (including the
 * mod-menu's default.txt) transparently, and saves/options stay shared.
 *
 * Data safety rules:
 *  - the contents of a real, non-empty Mods folder are MOVED into the instance (after
 *    asking); no backup is made. A differing item with the same name stops the switch;
 *  - links are removed with unlink/rmdir only (never recursive), so link targets are untouched;
 *  - a link we did not create (pointing outside our instances) is never replaced;
 *  - every switch is verified by writing a probe file through the link and any failure rolls back.
 */
const fs = require('fs'), fsp = fs.promises, path = require('path');

const IS_WIN = process.platform === 'win32';
const err = (m) => Object.assign(new Error(m), { human: true });
const norm = (p) => { const r = path.resolve(p); return IS_WIN ? r.toLowerCase() : r; };
const inside = (child, parent) => {
  const r = path.relative(parent, child);
  return r === '' || (r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r));
};
const realOf = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const samePath = (a, b) => !!a && !!b && norm(realOf(a)) === norm(realOf(b));

function slugify(name) {
  const s = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return s || 'instance';
}

/** kind: none | file | dir | link (link also reports its target) */
function linkInfo(p) {
  let st; try { st = fs.lstatSync(p); } catch { return { kind: 'none' }; }
  if (st.isSymbolicLink()) {
    let t = ''; try { t = path.resolve(path.dirname(p), fs.readlinkSync(p)); } catch {}
    return { kind: 'link', target: t };
  }
  return { kind: st.isDirectory() ? 'dir' : 'file' };
}
/** true if `link` is a link currently pointing at `target` */
function isLinkedTo(link, target) {
  if (!link || !target) return false;
  const li = linkInfo(link);
  return li.kind === 'link' && (norm(li.target) === norm(target) || samePath(link, target));
}
async function removeLink(p) {
  if (linkInfo(p).kind !== 'link') throw err('Refusing to remove "' + p + '": it is not a link.');
  try { await fsp.unlink(p); } catch { await fsp.rmdir(p); } // never recursive: the target stays intact
}
async function move(from, to) {
  try { return await fsp.rename(from, to); } catch (e) { if (e.code !== 'EXDEV') throw e; }
  // other drive: copy, then remove the original
  try { await fsp.cp(from, to, { recursive: true, errorOnExist: true, force: false }); }
  catch (e) { await fsp.rm(to, { recursive: true, force: true }).catch(() => {}); throw e; }
  try { await fsp.rm(from, { recursive: true, force: true }); }
  catch (e) { await fsp.cp(to, from, { recursive: true }); await fsp.rm(to, { recursive: true, force: true }); throw e; }
}
/** true if both paths hold the same files with the same content */
async function sameContent(a, b) {
  const sa = await fsp.lstat(a), sb = await fsp.lstat(b);
  if (sa.isFile() && sb.isFile()) return (await fsp.readFile(a)).equals(await fsp.readFile(b));
  if (!sa.isDirectory() || !sb.isDirectory()) return false;
  const x = (await fsp.readdir(a)).sort(), y = (await fsp.readdir(b)).sort();
  if (x.length !== y.length || x.some((n, i) => n !== y[i])) return false;
  for (const n of x) if (!(await sameContent(path.join(a, n), path.join(b, n)))) return false;
  return true;
}
async function verify(link, target) {
  if (!samePath(link, target)) throw new Error('the link does not resolve to the instance folder');
  const probe = '.pzmm-probe-' + process.pid + '-' + Date.now();
  await fsp.writeFile(path.join(link, probe), 'x');
  const seen = fs.existsSync(path.join(target, probe));
  await fsp.rm(path.join(target, probe), { force: true });
  if (!seen) throw new Error('files written through the link did not appear in the instance folder');
}
const hint = (e) => (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES') ? ' (close Project Zomboid and any program using the Mods folder, then retry)' : '');

/**
 * Make `link` (the game's Mods folder) point to `target` (the instance's mods folder).
 * opts.isManaged(p)  -> true when p is the mods folder of one of our instances
 * opts.confirmAdopt({link, names, target}) -> 'move' | 'cancel'
 */
async function activate(link, target, opts = {}) {
  if (!link) throw err('No Project Zomboid Mods folder is configured for this profile.');
  const isManaged = opts.isManaged || (() => false);
  const log = opts.log || (() => {});
  try { await fsp.mkdir(target, { recursive: true }); } catch (e) { throw err('Cannot create the instance folder "' + target + '": ' + e.message); }

  let li = linkInfo(link), imported = 0, prevTarget = null;
  const moved = [], dropped = []; // what left the real Mods folder, for rollback
  const restore = async () => {
    if (!moved.length && !dropped.length) return;
    await fsp.mkdir(link, { recursive: true });
    for (const n of moved) await move(path.join(target, n), path.join(link, n));
    for (const n of dropped) await fsp.cp(path.join(target, n), path.join(link, n), { recursive: true });
  };
  if (li.kind === 'link') {
    if (isLinkedTo(link, target)) { await verify(link, target).catch((e) => { throw err('The Mods link exists but does not work: ' + e.message); }); return { already: true }; }
    if (!isManaged(li.target)) throw err('The Mods folder "' + link + '" is a link to "' + li.target + '", which does not belong to this app. It was left untouched. Remove or move that link manually, or choose a different Mods folder in the left panel.');
    prevTarget = li.target;
    try { await removeLink(link); } catch (e) { throw err('Could not replace the old Mods link: ' + e.message + hint(e)); }
  } else if (li.kind === 'file') {
    throw err('"' + link + '" is a file, not a folder. Rename it or choose a different Mods folder.');
  } else if (li.kind === 'dir') {
    let names; try { names = await fsp.readdir(link); } catch (e) { throw err('Cannot read the Mods folder: ' + e.message); }
    if (!names.length) { await fsp.rmdir(link); }
    else {
      const choice = opts.confirmAdopt ? await opts.confirmAdopt({ link, names, target }) : 'cancel';
      if (choice !== 'move') throw err('Cancelled - your Mods folder was not changed.');
      const same = new Set(), clash = [];
      for (const n of names) {
        const to = path.join(target, n);
        if (!fs.existsSync(to)) continue;
        if (await sameContent(path.join(link, n), to)) same.add(n); else clash.push(n);
      }
      if (clash.length) throw err('The instance already has a different version of: ' + clash.join(', ') + '. Nothing was changed. Remove the one you do not want (from "' + link + '" or "' + target + '"), then try again.');
      try {
        for (const n of names) {
          if (same.has(n)) { await fsp.rm(path.join(link, n), { recursive: true, force: true }); dropped.push(n); }
          else { await move(path.join(link, n), path.join(target, n)); moved.push(n); imported++; }
        }
        await fsp.rmdir(link);
      } catch (e) {
        await restore().catch(() => {});
        throw err('Could not move the current mods into the instance: ' + e.message + hint(e));
      }
      log('Existing mods moved into the instance.');
    }
  }

  try {
    await fsp.mkdir(path.dirname(link), { recursive: true });
    await fsp.symlink(target, link, 'junction');
    await verify(link, target);
  } catch (e) { // roll back to exactly what was there before
    try { if (linkInfo(link).kind === 'link') await removeLink(link); } catch {}
    try { if (moved.length || dropped.length) await restore(); else if (prevTarget) await fsp.symlink(prevTarget, link, 'junction'); } catch {}
    throw err('Could not switch the Mods folder to the instance (everything was restored): ' + e.message + hint(e) + (IS_WIN ? '. Junctions require an NTFS drive.' : ''));
  }
  return { already: false, imported };
}

module.exports = { activate, linkInfo, isLinkedTo, removeLink, samePath, inside, slugify, norm, err, hint };
