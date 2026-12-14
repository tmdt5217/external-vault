'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const obsidian = Object.fromEntries(
  ['Plugin', 'Modal', 'SuggestModal', 'FuzzySuggestModal', 'PluginSettingTab', 'ItemView', 'Notice']
    .map((name) => [name, class {}]));
const window = { setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout };
const context = {
  module: { exports: {} }, window, Buffer, process, console: { ...console, log() {} },
  require: (id) => id === 'obsidian' ? obsidian : require(id),
};
vm.runInNewContext(source + '\nmodule.exports.api = { searchExternalEntries, prepareSearch, newestFirst, ExternalVaultView, CombinedSwitcherModal, ExternalFilesModal };', context);
const Plugin = context.module.exports;
const { searchExternalEntries: search, prepareSearch, newestFirst, ExternalVaultView, CombinedSwitcherModal, ExternalFilesModal } = Plugin.api;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-lite-'));
  const notes = path.join(root, 'notes');
  fs.mkdirSync(notes);
  const p = new Plugin();
  Object.assign(p, {
    app: {}, settings: {}, _lightOverride: true,
    externalMdDir: () => notes, externalAssetDir: () => notes,
    externalIndexPath: () => path.join(root, 'index.json'),
    refreshExternalPanels() {}, dbg() {},
  });
  t.after(() => {
    for (const key of ['_indexTimer','_indexSaveTimer','_panelRefreshTimer']) clearTimeout(p[key]);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { p, notes };
}

test('近期仅取创建时间最新的300篇，旧标题、别名、分页、快速切换均可用', async () => {
  const files = Array.from({length: 702}, (_, i) => ({
    abs: '/目录/笔记' + i + '.md', rel: '目录/笔记' + i + '.md', kind: 'md',
    aliases: i === 0 ? ['DLBCL'] : [], ctime: i + 1, mtime: 1000 - i,
  })).sort(newestFirst);
  files.unshift({kind:'pdf', abs:'/目录/附件.pdf'});
  const plugin = new Plugin();
  plugin.listExternalEntries = async () => files;
  plugin.activeExternalContext = () => null;
  const panel = new ExternalVaultView({}, plugin);
  panel.listEl = {empty() {}};
  panel.renderNode = tree => { panel.rows = tree.files; };
  await panel.refresh();
  assert.equal(panel.rows.length, 300);
  assert.equal(panel.rows[0].abs, '/目录/笔记701.md');
  assert.equal(search(files, '目录').length, 0);
  assert.equal(search(files, '笔记', 300, 600).length, 102);
  assert.equal(search(files, '笔记0')[0], files.at(-1));
  assert.equal(search(files, 'dlbcl')[0], files.at(-1));
  const sw = new CombinedSwitcherModal({}, plugin, []);
  assert.equal((await sw.getSuggestions('DLBCL'))[0].abs, files.at(-1).abs);
  const modal = new ExternalFilesModal({}, plugin, {mode:'open'});
  modal.files = files;
  assert.equal(modal.filtered().length, 300);
  modal.query = 'DLBCL';
  assert.equal(modal.filtered()[0], files.at(-1));
});

test('别名与正文分离，实测增删改名、单片保存和重启复用', async t => {
  const {p,notes} = fixture(t);
  const a = path.join(notes,'甲.md');
  const b = path.join(notes,'乙.md');
  fs.writeFileSync(a,'---\ndesc: ' + 'a'.repeat(5000) + '\naliases:\n  - 旧名\n  - 两个字\n---\n正文独有');
  fs.writeFileSync(b,'---\naliases: [other, 乙别称]\n---');
  const files = await p.listExternalEntries();
  assert.equal(search(files,'旧名')[0].abs,a);
  assert.equal(search(files,'正文独有').length,0);
  assert.equal(search(files,'other')[0].abs,b);
  const before = p._shardState.names.slice();
  fs.writeFileSync(a,'---\nalias: 新名\n---');
  await p.applyExternalFsChanges(['甲.md'],true);
  assert.equal(search(files,'旧名').length,0);
  assert.equal(search(files,'新名')[0].abs,a);
  assert.equal(p._externalNameCache.has('旧名'),false);
  await p.saveExternalIndex(p._indexCache.data.files,notes);
  assert.equal(before.filter((name,i) => name !== p._shardState.names[i]).length,1);
  p._indexCache = null;
  p.scanExternalFiles = () => assert.fail('不应重新建索引');
  assert.equal(search(await p.listExternalEntries(),'新名')[0].abs,a);
  fs.renameSync(a,path.join(notes,'丙.md'));
  fs.unlinkSync(b);
  await p.applyExternalFsChanges(['甲.md','乙.md','丙.md'],true);
  const fresh = await p.listExternalEntries();
  assert.equal(fresh.length,1);
  assert.equal(search(fresh,'新名')[0].rel,'丙.md');
});

test('四十万条模拟记录，搜索末尾的别名', () => {
  const files = Array.from({length:400000},(_,i)=>({kind:'md',abs:'/测试/医学笔记'+i+'.md',aliases:i===399999?['稀有别名']:[]}));
  files.forEach(prepareSearch);
  const times = [];
  for (let i=0;i<11;i++) {
    const start=performance.now();
    assert.equal(search(files,'稀有别名')[0],files.at(-1));
    times.push(performance.now()-start);
  }
  console.log('400k median (ms)',times.sort((a,b)=>a-b)[5]);
});

test('无数据库、额外进程或正文缓存依赖', () => {
  assert.doesNotMatch(source, /node:sqlite|largeLibraryIndex|_contentCache|LargeIndexRuntimeHelpModal/);
});

test('关闭期间修改别名和新建笔记，再启动时只补变化', async t => {
  const {p,notes} = fixture(t);
  const a = path.join(notes,'旧文.md');
  fs.writeFileSync(a,'---\naliases: [原名]\n---');
  await p.listExternalEntries();
  p._indexCache = null;
  fs.writeFileSync(a,'---\naliases: [修改后的别名]\n---');
  fs.writeFileSync(path.join(notes,'新文.md'),'---\naliases: [新增]\n---');
  assert.equal(search(await p.listExternalEntries(),'原名').length,1);
  await p.reconcileNoteChanges();
  const files = await p.listExternalEntries();
  assert.equal(search(files,'原名').length,0);
  assert.equal(search(files,'修改后的别名').length,1);
  assert.equal(search(files,'新增').length,1);
  assert.equal(files.length,2);
});
