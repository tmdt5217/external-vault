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
