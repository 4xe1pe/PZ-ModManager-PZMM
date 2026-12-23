'use strict';
/*
 * Workshop mod update logic (plain Node, no Electron; see test/updates.test.js).
 *
 * Version detection: GetPublishedFileDetails returns hcontent_file, the Steam content manifest id.
 * It changes when the item's files change, not when only its title or description changes, so it is
 * the primary signal. time_updated is used only when no manifest is returned.
 *
 * Replacement: SteamCMD downloads into its own folder. The mods are copied into a staging folder inside
 * the instance, verified against the current copy, and swapped in with renames on the same volume.
 * Every rename is recorded; if any step fails (including the index write) the recorded renames are
 * reversed, restoring the previous files. Old files are deleted only after the whole swap succeeded.
 */
const fs = require('fs'), fsp = fs.promises, path = require('path'), crypto = require('crypto');
const { localInfo } = require('./mods');

const err = (m) => Object.assign(new Error(m), { human: true });
const hint = (e) => (e && (e.code === 'EPERM' || e.code === 'EBUSY')
  ? ' Close Project Zomboid and any program using the mod folder, then retry.' : '');

/* ---------- version snapshots ---------- */

/** Version snapshot from a GetPublishedFileDetails entry. */
function snapOf(d) {
  if (!d) return null;
  const time = Number(d.time_updated) || 0;
  const manifest = d.hcontent_file ? String(d.hcontent_file) : null;
  return time || manifest ? { time, manifest } : null;
}

/** Version the local copy was downloaded at. Entries from older versions of the app have none. */
const downloadedSnap = (m) => m.snapDl || null;

/** Last version seen on Steam (set on download and on every "Check for updates"). */
const seenSnap = (m) => m.snapSeen || (m.remoteUpdated ? { time: m.remoteUpdated, manifest: null } : null);

/** true if `remote` is newer than `dl`. Manifest ids are authoritative; time is the fallback. */
function isNewer(dl, remote) {
  if (!remote) return false;
  if (!dl) return true; // local version unknown: verify by downloading
  if (dl.manifest && remote.manifest) return dl.manifest !== remote.manifest;
  return remote.time > dl.time;
}

/** Badge rule. Entries without a download snapshot keep the old wall-clock comparison. */
function updateAvailable(m) {
  if (!m || m.status === 'Failed' || !m.wid || m.wid === 'local') return false;
  const seen = seenSnap(m);
  if (!seen) return false;
  const dl = downloadedSnap(m);
  if (!dl) return seen.time * 1000 > (m.downloadedAt || 0); // legacy
  return isNewer(dl, seen);
}

/** 'update' | 'current' | 'error' | 'unknown' (never checked) | 'local' (not from the Workshop) | '' (failed download) */
function updateState(m) {
  if (!m || m.status === 'Failed') return '';
  if (!m.wid || m.wid === 'local') return 'local';
  if (m.checkError) return 'error';
  if (updateAvailable(m)) return 'update';
  return m.checkedAt ? 'current' : 'unknown';
}

const checkable = (m) => m.status === 'Downloaded' && m.wid && m.wid !== 'local' && m.name;

/** Asks Steam for the latest version of every item, in batches. Returns Map(wid -> details) of the items Steam knows. */
async function fetchRemote(wids, details) {
  const remote = new Map();
  for (let i = 0; i < wids.length; i += 100) {
    const list = await details(wids.slice(i, i + 100));
    if (!Array.isArray(list)) throw new Error('Steam returned an unexpected response.');
    for (const d of list) if (d && Number(d.result) === 1) remote.set(String(d.publishedfileid), d);
  }
  return remote;
}

/** Records on the index entries what Steam reported. Changes only the entries whose id was asked for. */
function applyRemote(idx, wids, remote) {
  const asked = new Set(wids), now = Date.now();
  for (const m of idx) {
    if (!checkable(m) || !asked.has(m.wid)) continue;
    const d = remote.get(m.wid), snap = snapOf(d);
    if (!snap) { m.checkError = 'Steam does not return this item (removed, private or unreachable).'; continue; }
    delete m.checkError; m.checkedAt = now; m.snapSeen = snap;
    if (d.time_updated) m.remoteUpdated = Number(d.time_updated);
  }
}

/**
 * Check only: nothing is downloaded and no mod file is touched.
 * ctx: readIdx(), details(ids), saveIdx(arr). The index is re-read after Steam answers, so changes made meanwhile are kept.
 * Returns { results: [{name, r, msg}], checked, updates, upToDate, failed }.
 */
async function checkUpdates({ readIdx, details, saveIdx }) {
  const wids = [...new Set((await readIdx()).filter(checkable).map((m) => m.wid))];
  const out = { results: [], checked: wids.length, updates: 0, upToDate: 0, failed: 0 };
  if (!wids.length) return out;
  const remote = await fetchRemote(wids, details);
  const idx = await readIdx();
  applyRemote(idx, wids, remote);
  await saveIdx(idx);
  for (const wid of wids) {
    const list = idx.filter((m) => checkable(m) && m.wid === wid);
    if (!list.length) continue;
    const name = list[0].workshopTitle || list[0].title || list[0].name;
    if (list.some((m) => m.checkError)) { out.failed++; out.results.push({ name, r: 'Failed', msg: list[0].checkError }); }
    else if (list.some(updateAvailable)) { out.updates++; out.results.push({ name, r: 'Update available' }); }
    else { out.upToDate++; out.results.push({ name, r: 'Up to date' }); }
  }
  const order = { 'Update available': 0, Failed: 1, 'Up to date': 2 };
  out.results.sort((a, b) => order[a.r] - order[b.r]);
  return out;
}

/* ---------- helpers ---------- */

async function hashDir(d) {
  const h = crypto.createHash('sha1');
  const walk = async (p, rel) => {
    const es = (await fsp.readdir(p, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of es) {
      const r = rel + '/' + e.name; h.update(r);
      if (e.isDirectory()) await walk(path.join(p, e.name), r);
      else h.update(await fsp.readFile(path.join(p, e.name)));
    }
  };
  await walk(d, '');
  return h.digest('hex');
}

async function removeEmptyDirs(list) {
  for (const d of list) await fsp.rmdir(d).catch(() => {});
}

/* ---------- transactional replacement ---------- */

/**
 * ctx:
 *   wid                 Workshop item id
 *   libDir, modsDir     instance library folder and instance Mods folder
 *   found               [{dir, name, title}] mods in the freshly downloaded item (dirs live in SteamCMD's folder)
 *   targets             index entries (status Downloaded) currently held for this item
 *   stageRoot           folder inside libDir for the new copies (same volume)
 *   stashRoot           folder inside libDir for the old copies (same volume)
 *   commit({changed, unchanged, added})   writes the index; a throw rolls the swap back
 *   onPhase(text)       optional progress callback
 *   installedAs(name)   optional; Mods folder names holding the installed copy of a mod (default: the same name)
 *   force               optional Set of names whose installed copy must be replaced even if the library copy is current
 * Returns { changed, unchanged, added, keptBackups }.
 */
async function performUpdate(ctx) {
  const { wid, libDir, modsDir, found, targets, stageRoot, stashRoot, commit, onPhase = () => {} } = ctx;
  const installedAs = ctx.installedAs || ((n) => (fs.existsSync(path.join(modsDir, n)) ? [n] : []));
  const force = ctx.force || new Set();

  const names = found.map((f) => f.name);
  if (new Set(names).size !== names.length) throw err('The downloaded item contains two mods with the same folder name. Nothing was changed.');
  const missing = targets.map((t) => t.name).filter((n) => !names.includes(n));
  if (missing.length) throw err(`The new version no longer contains ${missing.join(', ')}. Nothing was changed; your current copy was kept.`);

  const lib = path.join(libDir, wid);
  const newDir = path.join(stageRoot, 'new');
  const modStage = path.join(stageRoot, 'mods');
  const stash = path.join(stashRoot, 'lib');
  const mstash = path.join(stashRoot, 'mods');
  const keptBackups = [];
  const result = { changed: [], unchanged: [], added: [], keptBackups };
  let keepAll = false;

  try {
    onPhase('Verifying');
    await fsp.mkdir(newDir, { recursive: true });
    const oldHash = {};
    for (const f of found) {
      await fsp.cp(f.dir, path.join(newDir, f.name), { recursive: true, errorOnExist: true, force: false });
      const live = path.join(lib, f.name);
      oldHash[f.name] = fs.existsSync(live) ? await hashDir(live) : null;
      const newHash = await hashDir(path.join(newDir, f.name));
      let outdated = false;
      if (force.has(f.name)) for (const dir of installedAs(f.name)) if ((await hashDir(path.join(modsDir, dir))) !== newHash) outdated = true;
      if (oldHash[f.name] === newHash && !outdated) result.unchanged.push(f.name);
      else {
        result.changed.push(f.name);
        if (!targets.some((t) => t.name === f.name)) result.added.push(f.name);
      }
    }

    // Content identical: nothing on disk changes, only the version snapshot is recorded.
    if (!result.changed.length) {
      await commit({ changed: [], unchanged: result.unchanged, added: [] });
      return result;
    }

    const steps = [];
    for (const n of result.changed) {
      steps.push({ kind: 'lib', incoming: path.join(newDir, n), dest: path.join(lib, n), backup: path.join(stash, n) });
      for (const dir of installedAs(n)) { // only installed mods get their Mods-folder copy replaced
        const md = path.join(modsDir, dir), copy = path.join(modStage, dir);
        await fsp.mkdir(modStage, { recursive: true });
        await fsp.cp(path.join(newDir, n), copy, { recursive: true, errorOnExist: true, force: false });
        // if the installed copy differs from both the old library copy and the new version, keep its backup
        const have = await hashDir(md);
        const edited = have !== oldHash[n] && have !== (await hashDir(copy));
        steps.push({ kind: 'mods', incoming: copy, dest: md, backup: path.join(mstash, dir), edited });
      }
    }

    onPhase('Replacing');
    const undo = [];
    try {
      for (const s of steps) {
        if (fs.existsSync(s.dest)) {
          await fsp.mkdir(path.dirname(s.backup), { recursive: true });
          await fsp.rename(s.dest, s.backup);
          undo.push(() => fsp.rename(s.backup, s.dest));
        }
        await fsp.mkdir(path.dirname(s.dest), { recursive: true });
        await fsp.rename(s.incoming, s.dest);
        undo.push(() => fsp.rename(s.dest, s.incoming));
      }
      await commit({ changed: result.changed, unchanged: result.unchanged, added: result.added });
    } catch (e) {
      const failed = [];
      for (const u of undo.reverse()) { try { await u(); } catch (x) { failed.push(x.message); } }
      if (failed.length) {
        keepAll = true;
        throw err(`Update failed and the automatic rollback was incomplete (${failed.join('; ')}). Previous files are kept in ${stashRoot}. Original error: ${e.message}`);
      }
      throw err(`Update failed, the previous version was restored: ${e.message}${hint(e)}`);
    }

    // Success: the old copies are removed, except edited installed copies, which are kept.
    onPhase('Cleaning up');
    for (const s of steps) {
      if (!fs.existsSync(s.backup)) continue;
      if (s.kind === 'mods' && s.edited) { keptBackups.push(s.backup); continue; }
      await fsp.rm(s.backup, { recursive: true, force: true }).catch(() => keptBackups.push(s.backup));
    }
    return result;
  } catch (e) {
    if (e.human) throw e;
    throw err('Update could not be prepared; nothing was changed: ' + e.message);
  } finally {
    if (!keepAll) {
      await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
      await removeEmptyDirs([stash, mstash, stashRoot]);
    }
  }
}

/* ---------- update every installed mod of one instance ---------- */

/** Mods folder names that hold this entry. A "keep both" push installs as <name>_<wid>, which then wins over <name>. */
function installedDirs(modsDir, m) {
  let all = [];
  try { all = fs.readdirSync(modsDir); } catch { return []; }
  const own = (m.name + '_' + m.wid).toLowerCase();
  const suffixed = all.filter((d) => { const n = d.toLowerCase(); return n === own || (n.startsWith(own + '_') && /^\d+$/.test(n.slice(own.length + 1))); });
  return suffixed.length ? suffixed : all.filter((d) => d === m.name);
}

/** true if the installed copy is not the library copy and is older than the version on Steam (the version snapshot describes the library copy only). */
async function installedOutdated(libDir, modsDir, m, snap) {
  if (!snap) return false;
  for (const dir of installedDirs(modsDir, m)) {
    const md = path.join(modsDir, dir), lib = path.join(libDir, m.wid, m.name);
    const info = await localInfo(md);
    if (!info || info.time >= snap.time * 1000) continue;
    if (!fs.existsSync(lib) || (await hashDir(lib)) !== (await hashDir(md))) return true;
  }
  return false;
}

/**
 * Names the downloaded mods after the entries they replace. An installed folder may have been renamed,
 * so a mod is matched by folder name, then by mod id, then by the <name>_<wid> suffix.
 */
async function matchFound(found, targets, modsDir, readInfo) {
  const ids = new Map();
  for (const f of found) ids.set(f, String((await readInfo(f.info || f.dir)).id || '').toLowerCase());
  const out = [], used = new Set();
  for (const t of targets) {
    let id = String(t.modId || '').toLowerCase();
    if (!id) for (const dir of installedDirs(modsDir, t)) { const i = await localInfo(path.join(modsDir, dir)); if (i) id = i.id; }
    const f = found.find((x) => x.name === t.name) || (id && found.find((x) => ids.get(x) === id))
      || found.find((x) => (t.name + '_').startsWith(x.name + '_' + t.wid + '_'));
    if (f && !out.some((x) => x.name === t.name)) { used.add(f); out.push({ ...f, name: t.name }); }
  }
  return out.concat(found.filter((f) => !used.has(f) && !out.some((x) => x.name === f.name)));
}

/**
 * Checks every Workshop mod installed in the instance's Mods folder and replaces the ones that have a newer version.
 * Library entries that are not installed are ignored. Installed mods added by hand (entries flagged `local`,
 * with a Workshop ID) become normal library entries once they are updated.
 * ctx:
 *   idx                 the instance's index entries plus its hand-installed mods
 *   libDir, modsDir     the instance's folders (nothing outside them is ever touched)
 *   details(ids)        Steam GetPublishedFileDetails
 *   download(wid)       downloads the item with SteamCMD and returns [{dir, name, title, info}] (throws on failure)
 *   readInfo(dir)       reads mod.info of a downloaded mod -> { id, requires }
 *   saveIdx(arr)        writes the index
 *   onProgress(text)    optional; aborted() optional, returns true to stop before the next item
 * Mods are processed one item at a time through performUpdate, so an item that fails is left exactly as it was.
 * Returns { results: [{name, r, msg}], checked, upToDate, updated, failed }.
 */
async function updateAll(ctx) {
  const { libDir, modsDir, details, download, readInfo, saveIdx, onProgress = () => {}, aborted = () => false } = ctx;
  let cur = ctx.idx;
  const results = [];
  const groups = new Map();
  for (const m of cur) {
    if (!checkable(m) || !installedDirs(modsDir, m).length) continue;
    if (!groups.has(m.wid)) groups.set(m.wid, []);
    groups.get(m.wid).push(m);
  }
  const out = { results, checked: groups.size, upToDate: 0, updated: 0, failed: 0 };
  if (!groups.size) return out;

  const titleOf = (list) => list[0].workshopTitle || list[0].title || list[0].name;
  onProgress(`Checking ${groups.size} Workshop item(s) for updates…`);
  const remote = await fetchRemote([...groups.keys()], details);
  applyRemote(cur, [...groups.keys()], remote);

  const todo = [];
  for (const [wid, list] of groups) {
    const d = remote.get(wid);
    if (!d) { out.failed++; results.push({ name: titleOf(list), r: 'Failed', msg: 'Steam does not return this item (removed, private or unreachable). It was left unchanged.' }); continue; }
    const snap = snapOf(d), force = new Set();
    try {
      for (const m of list) if (m.local || await installedOutdated(libDir, modsDir, m, snap)) force.add(m.name);
    } catch (e) { out.failed++; results.push({ name: titleOf(list), r: 'Failed', msg: 'Could not read the installed files: ' + e.message }); continue; }
    if (list.some((m) => updateAvailable(m) || (!m.local && force.has(m.name)))) todo.push({ wid, list, d, snap, force });
    else { out.upToDate++; results.push({ name: titleOf(list), r: 'Up to date' }); }
  }
  await saveIdx(cur); // remember what Steam reported, like "Check for updates" does
  if (!todo.length) { onProgress('Everything is already up to date.'); return out; }

  let n = 0;
  for (const { wid, list, d, snap, force } of todo) {
    n++;
    const title = d.title || titleOf(list);
    if (aborted()) { results.push({ name: title, r: 'Skipped', msg: 'Cancelled before it was downloaded.' }); continue; }
    const tag = `Updating “${title}” (${n}/${todo.length})`;
    try {
      onProgress(`${tag}: downloading…`);
      const mine = (m) => m.wid === wid && m.status === 'Downloaded';
      const targets = cur.filter(mine);
      const found = await matchFound(await download(wid), targets, modsDir, readInfo);
      const byHand = targets.every((m) => m.local);
      const res = await performUpdate({
        wid, libDir, modsDir, found, targets, force,
        installedAs: (name) => installedDirs(modsDir, { wid, name }),
        stageRoot: path.join(libDir, '.pzmm-stage-' + wid), stashRoot: path.join(libDir, '.pzmm-stash-' + wid + '-' + Date.now()),
        onPhase: (p) => onProgress(`${tag}: ${p.toLowerCase()}…`),
        commit: async ({ added }) => {
          const next = cur.filter((m) => !(m.wid === wid && m.status === 'Failed')).map((m) => (mine(m)
            ? { ...m, id: wid + '/' + m.name, local: undefined, downloadedAt: Date.now(), remoteUpdated: Number(d.time_updated) || m.remoteUpdated, snapDl: snap, snapSeen: snap, workshopTitle: d.title || m.workshopTitle, checkedAt: Date.now() } : m));
          for (const m of next) if (mine(m) && !m.modId) { const f = found.find((x) => x.name === m.name), info = await readInfo(f.info || f.dir); Object.assign(m, { modId: info.id, requires: info.requires }); }
          for (const name of added) {
            const f = found.find((x) => x.name === name), info = await readInfo(f.info || f.dir);
            next.push({ id: wid + '/' + name, wid, name, title: f.title, workshopTitle: d.title, status: 'Downloaded', downloadedAt: Date.now(), checkedAt: Date.now(), remoteUpdated: Number(d.time_updated) || 0, snapDl: snap, snapSeen: snap, selected: !byHand, modId: info.id, requires: info.requires });
          }
          await saveIdx(next);
          cur = next;
        }
      });
      if (res.changed.length) { out.updated++; results.push({ name: title, r: 'Updated', msg: res.changed.length > 1 ? `${res.changed.length} mods` : '' }); }
      else { out.upToDate++; results.push({ name: title, r: 'Up to date', msg: 'The files were already identical.' }); }
    } catch (e) {
      const msg = (e && e.message) || String(e);
      out.failed++; results.push({ name: title, r: 'Failed', msg }); onProgress(`${tag} failed: ${msg}`);
    }
  }
  return out;
}

module.exports = { updateAll, checkUpdates, updateState, snapOf, downloadedSnap, seenSnap, isNewer, updateAvailable, hashDir, performUpdate };