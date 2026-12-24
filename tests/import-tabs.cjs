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
const notices = [];
obsidian.Notice = class {
  constructor(text, duration) { notices.push({ text, duration }); }
};
const window = { setTimeout, clearTimeout };
const context = {
  module: { exports: {} }, window, Buffer, process, console: { ...console, log() {} },
  require: (id) => id === 'obsidian' ? obsidian : require(id),
};
vm.runInNewContext(source, context);
const Plugin = context.module.exports;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-import-tabs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vaultRoot = path.join(root, 'vault');
  const external = path.join(root, 'external');
  fs.mkdirSync(vaultRoot);
  fs.mkdirSync(external);
  const src = path.join(external, '示例.md');
  fs.writeFileSync(src, '# 测试笔记\n');
  const plugin = new Plugin();
  const file = { path: 'file:' + src };
  const leaves = [];
  plugin.settings = {
    contextMenuMoveSource: true,
    contextMenuVaultMdFolder: '',
    contextMenuUseDefaultAttachmentFolder: false,
    cutUseTrash: false,
  };
  plugin.app = {
    workspace: {
      iterateAllLeaves(fn) { leaves.forEach(fn); },
      setActiveLeaf(leaf) { this.activeLeaf = leaf; },
    },
    vault: {
      adapter: { basePath: vaultRoot },
      async create(rel, text) {
        await fs.promises.writeFile(path.join(vaultRoot, rel), text);
        return { path: rel };
      },
    },
  };
  plugin.sharedAssets = async () => new Set();
  plugin.rewriteExternalReferrers = async () => 0;
  plugin.updateIndexAfterMove = async () => {};
  plugin.backupDirFor = () => null;
  plugin.saveData = async () => {};
  const addTab = ({ deferred = false, fail = false, inputFile = file } = {}) => {
    const tab = {
      view: deferred ? {} : { file: inputFile },
      state: { type: 'markdown', state: { file: inputFile.path, mode: deferred ? 'source' : 'preview' } },
      getViewState() { return this.state; },
      async setViewState(state) {
        assert(fs.existsSync(src), '源笔记必须留到标签切换完成');
        assert.equal(state.active, false);
        if (fail) return;
        this.state = state;
        if (!deferred) this.view.file = { path: state.state.file };
      },
    };
    leaves.push(tab);
    return tab;
  };
  return { plugin, src, vaultRoot, file, addTab };
}

test('移入时两个分栏和未加载的标签都原位指向同一个库内笔记', async (t) => {
  const { plugin, src, vaultRoot, file, addTab } = fixture(t);
  const left = addTab();
  const right = addTab();
  const deferred = addTab({ deferred: true });
  const unrelated = addTab({ inputFile: { path: '另一篇.md' } });
  plugin.app.workspace.activeLeaf = right;
  const result = await plugin.contextMoveIn(file);

  assert.deepEqual(notices.at(-1), { text: '已移至内库 · 1 篇笔记', duration: 2000 });
  assert.equal(result.removed, 1);
  assert.equal(left.state.state.file, '示例.md');
  assert.equal(right.state.state.file, '示例.md');
  assert.equal(deferred.state.state.file, '示例.md');
  assert.equal(deferred.state.state.mode, 'source');
  assert.equal(unrelated.state.state.file, '另一篇.md');
  assert.equal(plugin.app.workspace.activeLeaf, right);
  assert.equal(fs.existsSync(src), false);
  assert.equal(fs.readFileSync(path.join(vaultRoot, '示例.md'), 'utf8'), '# 测试笔记\n');
});

test('一个标签未切换成功时，库外原件仍供那个标签使用', async (t) => {
  const { plugin, src, vaultRoot, file, addTab } = fixture(t);
  const left = addTab();
  const right = addTab({ fail: true });
  const result = await plugin.contextMoveIn(file);

  assert.equal(result.removed, 0);
  assert.match(notices.at(-1).text, /未全部完成[\s\S]*保留库外源文件/);
  assert.match(result.skipped, /保留库外源文件/);
  assert.equal(left.state.state.file, '示例.md');
  assert.equal(right.state.state.file, file.path);
  assert(fs.existsSync(src));
  assert(fs.existsSync(path.join(vaultRoot, '示例.md')));
});

test('后台标签从保存的路径解析文件，菜单只移出被右键点击的笔记', async () => {
  const plugin = new Plugin();
  const handlers = new Map();
  const background = { path: 'folder/background.md', basename: 'background' };
  const active = { view: { file: { path: 'active.md' } } };
  plugin.settings = { contextMenuEnabled: true };
  plugin.app = {
    vault: { adapter: { basePath: os.tmpdir() }, getFileByPath: (rel) => rel === background.path ? background : null },
    workspace: { activeLeaf: active, on: (name, handler) => handlers.set(name, handler) },
  };
  plugin.registerEvent = () => {};
  plugin.guard = (fn) => fn();
  const moved = [];
  plugin.contextMoveOut = (files) => { moved.push(...files); };
  plugin.registerContextMenus();
  const leaf = { view: {}, getViewState: () => ({ type: 'markdown', state: { file: background.path } }) };
  const menu = { items: [], addItem(build) {
    const item = {
      titleEl: {},
      setTitle(title) { this.titleEl.textContent = title; return this; },
      setIcon() { return this; },
      setSection() { return this; },
      onClick(fn) { this.click = fn; return this; },
    };
    build(item);
    this.items.push(item);
  } };
  handlers.get('file-menu')(menu, background, 'tab-header');
  handlers.get('leaf-menu')(menu, leaf);
  handlers.get('leaf-menu')(menu, leaf);
  assert.equal(menu.items.length, 3);
  menu.items[0].click();
  assert.deepEqual(moved, [background]);
  assert.equal(plugin.app.workspace.activeLeaf, active);
});

for (const missing of [false, true]) {
  test('移出时按实际解析结果统计四张短链接图片' + (missing ? '，只报告另一个缺失附件' : '，不误报'), async t => {
    const { plugin, src, vaultRoot } = fixture(t);
    const mdDestDir = path.dirname(src);
    const assetDestDir = path.join(mdDestDir, 'attachments');
    const note = path.join(vaultRoot, '材料', '签约.md');
    fs.mkdirSync(path.dirname(note));
    fs.mkdirSync(path.join(vaultRoot, '图片'));
    const names = ['IMG_8043.png', 'Pasted image 01.png', 'Pasted image 02.png', 'Pasted image 03.png'];
    for (const name of names) fs.writeFileSync(path.join(vaultRoot, '图片', name), name);
    plugin.app.metadataCache = {
      getFirstLinkpathDest(name) {
        return names.includes(name) ? { path: '图片/' + name } : null;
      },
    };
    fs.writeFileSync(note, [
      ...names.map(name => '![[' + name + ']]'),
      '![[IMG_8043.png|200]]', '[[另一篇笔记]]', '[说明](说明.md)',
      '![](https://example.org/test.png)', missing ? '![[缺失.png]]' : '',
    ].join('\n'));
    const result = await plugin.executeTransfer([note], 'out', {
      moveSource: false, paths: { vRoot: vaultRoot, mdDestDir, assetDestDir, relAssetDir: 'attachments' },
    });
    const notice = notices.at(-1);
    if (missing) {
      assert.match(notice.text, /签约.md → 缺失.png/);
      assert.doesNotMatch(notice.text, /IMG_8043/);
      assert.equal(notice.duration, 12000);
    } else assert.deepEqual(notice, { text: '已复制到外库 · 1 篇笔记、4 个附件', duration: 2000 });
    assert.equal(result.assets, 4);
    assert.equal(result.missingRefs, Number(missing));
    const output = fs.readFileSync(path.join(mdDestDir, '签约.md'), 'utf8');
    assert.equal(output.includes('![[缺失.png]]'), missing);
    for (const name of names) assert.equal(fs.readFileSync(path.join(assetDestDir, name), 'utf8'), name);
  });
}
