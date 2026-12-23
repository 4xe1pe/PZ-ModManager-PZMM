'use strict';
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { findWorkshopIds, withLocal } = require('../src/mods');

const put = (dir, id) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'mod.info'), `name=${id}\nid=${id}\n`); };

test('hand-installed mods get their Workshop ID from copies on disk', async () => {
  const t = fs.mkdtempSync(path.join(os.tmpdir(), 'pz-')), modsDir = path.join(t, 'mods'), root = path.join(t, 'content');
  put(path.join(modsDir, 'Known'), 'Known'); put(path.join(modsDir, 'B42', '42'), 'Fortytwo'); put(path.join(modsDir, 'Mine'), 'Mine');
  put(path.join(root, '111', 'mods', 'Known'), 'Known'); put(path.join(root, '222', 'mods', 'B42', '42'), 'Fortytwo');
  const locals = await withLocal({ modsDir }, []);
  const out = await findWorkshopIds(locals, modsDir, [root, path.join(t, 'none')]);
  assert.deepStrictEqual(Object.fromEntries(out.map((m) => [m.name, m.wid])), { B42: '222', Known: '111', Mine: 'local' });
  fs.rmSync(t, { recursive: true, force: true });
});
