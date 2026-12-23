const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), path = require('path'), os = require('os');
const U = require('../src/updates');

const put = (f, c = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); };
const read = (f) => fs.readFileSync(f, 'utf8');
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pzmm-upd-'));
  return { root, libDir: path.join(root, 'library'), modsDir: path.join(root, 'mods'), steam: path.join(root, 'steam') };
}
const entry = (wid, name, extra = {}) => ({ id: wid + '/' + name, wid, name, title: name, workshopTitle: 'Item ' + wid, status: 'Downloaded', downloadedAt: 1000, remoteUpdated: 1, snapDl: { time: 1, manifest: 'm1' }, selected: true, ...extra });
const detail = (wid, manifest, time = 2) => ({ publishedfileid: wid, result: 1, title: 'Item ' + wid, time_updated: time, hcontent_file: manifest });

function run(t, idx, remote, files, opts = {}) {
  const downloads = [];
  let saved = null;
  const ctx = {
    idx, libDir: t.libDir, modsDir: t.modsDir,
    details: async () => remote,
    download: async (wid) => {
      downloads.push(wid);
      if (opts.fail && opts.fail.includes(wid)) throw new Error('SteamCMD failed');
      const out = [];
      for (const [name, content] of Object.entries(files[wid] || {})) { const d = path.join(t.steam, wid, name); put(path.join(d, 'mod.info'), content); out.push({ dir: d, name, title: name, info: d }); }
      return out;
    },
    readInfo: async () => ({ id: 'x', requires: [] }),
    saveIdx: async (a) => { if (opts.saveFails) throw new Error('disk full'); saved = JSON.parse(JSON.stringify(a)); },
    onProgress: () => {}, aborted: () => false
  };
  return U.updateAll(ctx).then((r) => ({ r, downloads, saved: () => saved }));
}

test('updates only mods with a newer version and skips up-to-date ones', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'old'); put(path.join(t.modsDir, 'A', 'mod.info'), 'old');
  put(path.join(t.libDir, '2', 'B', 'mod.info'), 'b'); put(path.join(t.modsDir, 'B', 'mod.info'), 'b');
  const idx = [entry('1', 'A'), entry('2', 'B')];
  const { r, downloads, saved } = await run(t, idx, [detail('1', 'm2'), detail('2', 'm1', 1)], { 1: { A: 'new' } });
  assert.deepEqual(downloads, ['1']);
  assert.equal(r.updated, 1); assert.equal(r.upToDate, 1); assert.equal(r.failed, 0);
  assert.equal(read(path.join(t.libDir, '1', 'A', 'mod.info')), 'new');
  assert.equal(read(path.join(t.modsDir, 'A', 'mod.info')), 'new');
  assert.equal(read(path.join(t.libDir, '2', 'B', 'mod.info')), 'b');
  const a = saved().find((m) => m.id === '1/A');
  assert.equal(a.snapDl.manifest, 'm2');
  assert.ok(a.downloadedAt > 1000);
  assert.ok(!U.updateAvailable(a));
  assert.deepEqual(fs.readdirSync(t.libDir).sort(), ['1', '2']); // no staging leftovers
});

test('a library mod that is not installed is ignored', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'old'); fs.mkdirSync(t.modsDir, { recursive: true });
  const { r, downloads } = await run(t, [entry('1', 'A')], [detail('1', 'm2')], { 1: { A: 'new' } });
  assert.deepEqual([r.checked, downloads.length], [0, 0]);
  assert.equal(read(path.join(t.libDir, '1', 'A', 'mod.info')), 'old');
  assert.equal(fs.existsSync(path.join(t.modsDir, 'A')), false);
});

test('a failed download leaves the current files and the index untouched and does not stop other mods', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'old'); put(path.join(t.modsDir, 'A', 'mod.info'), 'old');
  put(path.join(t.libDir, '2', 'B', 'mod.info'), 'oldB'); put(path.join(t.modsDir, 'B', 'mod.info'), 'oldB');
  const { r, saved } = await run(t, [entry('1', 'A'), entry('2', 'B')], [detail('1', 'm2'), detail('2', 'm2')], { 2: { B: 'newB' } }, { fail: ['1'] });
  assert.equal(r.failed, 1); assert.equal(r.updated, 1);
  assert.equal(read(path.join(t.libDir, '1', 'A', 'mod.info')), 'old');
  assert.equal(read(path.join(t.modsDir, 'A', 'mod.info')), 'old');
  assert.equal(read(path.join(t.libDir, '2', 'B', 'mod.info')), 'newB');
  assert.equal(saved().find((m) => m.id === '1/A').snapDl.manifest, 'm1');
  assert.ok(r.results.some((x) => x.r === 'Failed' && /SteamCMD failed/.test(x.msg)));
});

test('if writing the index fails the previous files are restored', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'old'); put(path.join(t.modsDir, 'A', 'mod.info'), 'old');
  const { r } = await run(t, [entry('1', 'A')], [detail('1', 'm2')], { 1: { A: 'new' } }, { saveFails: false });
  assert.equal(r.updated, 1);
  const t2 = setup();
  put(path.join(t2.libDir, '1', 'A', 'mod.info'), 'old'); put(path.join(t2.modsDir, 'A', 'mod.info'), 'old');
  let calls = 0;
  const res = await U.updateAll({
    idx: [entry('1', 'A')], libDir: t2.libDir, modsDir: t2.modsDir, details: async () => [detail('1', 'm2')],
    download: async () => { const d = path.join(t2.steam, '1', 'A'); put(path.join(d, 'mod.info'), 'new'); return [{ dir: d, name: 'A', title: 'A', info: d }]; },
    readInfo: async () => ({ id: '', requires: [] }),
    saveIdx: async () => { if (++calls > 1) throw new Error('disk full'); }
  });
  assert.equal(res.failed, 1);
  assert.equal(read(path.join(t2.libDir, '1', 'A', 'mod.info')), 'old');
  assert.equal(read(path.join(t2.modsDir, 'A', 'mod.info')), 'old');
});

test('failed entries, local mods and unreachable items are never downloaded', async () => {
  const t = setup();
  put(path.join(t.modsDir, 'C', 'mod.info'), 'c');
  const idx = [entry('1', 'A', { status: 'Failed' }), entry('local', 'L'), entry('3', 'C')];
  const { r, downloads } = await run(t, idx, [{ publishedfileid: '3', result: 9 }], {});
  assert.deepEqual(downloads, []);
  assert.equal(r.checked, 1); assert.equal(r.failed, 1);
});

test('abort skips the remaining items', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'old'); put(path.join(t.modsDir, 'A', 'mod.info'), 'old');
  const r = await U.updateAll({
    idx: [entry('1', 'A')], libDir: t.libDir, modsDir: t.modsDir, details: async () => [detail('1', 'm2')],
    download: async () => { throw new Error('should not run'); }, readInfo: async () => ({}), saveIdx: async () => {}, aborted: () => true
  });
  assert.equal(r.results[0].r, 'Skipped'); assert.equal(read(path.join(t.libDir, '1', 'A', 'mod.info')), 'old');
});

test('legacy entries without a snapshot are compared by download time', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'old'); put(path.join(t.modsDir, 'A', 'mod.info'), 'old');
  const legacy = { id: '1/A', wid: '1', name: 'A', title: 'A', status: 'Downloaded', downloadedAt: 5000, remoteUpdated: 1 };
  const { downloads } = await run(t, [legacy], [detail('1', 'm9', 100)], { 1: { A: 'new' } }); // 100s < 5000ms? 100*1000 > 5000 -> update
  assert.deepEqual(downloads, ['1']);
});

test('check only: reports each item, downloads nothing, and records the result', async () => {
  let idx = [entry('1', 'A'), entry('2', 'B'), entry('3', 'C'), entry('local', 'L')];
  const r = await U.checkUpdates({ readIdx: async () => JSON.parse(JSON.stringify(idx)), saveIdx: async (a) => { idx = a; },
    details: async () => [detail('1', 'm2'), detail('2', 'm1'), { publishedfileid: '3', result: 9 }] });
  assert.deepEqual([r.checked, r.updates, r.upToDate, r.failed], [3, 1, 1, 1]);
  assert.deepEqual(idx.map(U.updateState), ['update', 'current', 'error', 'local']);
});

test('a copy kept by an earlier update does not block the next one', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'old'); put(path.join(t.modsDir, 'A', 'mod.info'), 'edited by user');
  put(path.join(t.libDir, '.pzmm-stash-1', 'mods', 'A', 'mod.info'), 'kept earlier');
  const { r } = await run(t, [entry('1', 'A')], [detail('1', 'm2')], { 1: { A: 'new' } });
  assert.equal(r.updated, 1); assert.equal(read(path.join(t.modsDir, 'A', 'mod.info')), 'new');
  assert.equal(read(path.join(t.libDir, '.pzmm-stash-1', 'mods', 'A', 'mod.info')), 'kept earlier');
});

const age = (dir) => fs.utimesSync(path.join(dir, 'mod.info'), new Date(1000), new Date(1000));

test('a hand-installed mod in a renamed folder is updated and tracked afterwards', async () => {
  const t = setup();
  put(path.join(t.modsDir, 'MyFolder', 'mod.info'), 'id=x\nold'); age(path.join(t.modsDir, 'MyFolder'));
  const local = { id: 'local/MyFolder', wid: '1', name: 'MyFolder', title: 'A', status: 'Downloaded', downloadedAt: 1000, local: true };
  const { r, saved } = await run(t, [local], [detail('1', 'm2', 100)], { 1: { A: 'id=x\nnew' } });
  assert.equal(r.updated, 1);
  assert.equal(read(path.join(t.modsDir, 'MyFolder', 'mod.info')), 'id=x\nnew');
  const e = saved().find((m) => m.id === '1/MyFolder');
  assert.ok(e && !e.local && !U.updateAvailable(e));
});

test('an outdated installed copy is updated even when the library copy is already current', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'id=x\nnew'); put(path.join(t.modsDir, 'A', 'mod.info'), 'id=x\nold'); age(path.join(t.modsDir, 'A'));
  const { r } = await run(t, [entry('1', 'A', { snapDl: { time: 100, manifest: 'm2' } })], [detail('1', 'm2', 100)], { 1: { A: 'id=x\nnew' } });
  assert.equal(r.updated, 1); assert.equal(read(path.join(t.modsDir, 'A', 'mod.info')), 'id=x\nnew');
});

test('a mod installed as <name>_<wid> is updated without touching the other mod called <name>', async () => {
  const t = setup();
  put(path.join(t.libDir, '1', 'A', 'mod.info'), 'old'); put(path.join(t.modsDir, 'A_1', 'mod.info'), 'old'); put(path.join(t.modsDir, 'A', 'mod.info'), 'other mod');
  await run(t, [entry('1', 'A')], [detail('1', 'm2')], { 1: { A: 'new' } });
  assert.equal(read(path.join(t.modsDir, 'A_1', 'mod.info')), 'new');
  assert.equal(read(path.join(t.modsDir, 'A', 'mod.info')), 'other mod');
});
