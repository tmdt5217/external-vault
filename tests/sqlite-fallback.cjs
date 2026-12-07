'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: wait } = require('node:timers/promises');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const missingSqlite = 'No such built-in module: node:sqlite';
const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
const nodeDirectory = path.join(os.tmpdir(), 'ev-simulated-node');
const nodeExecutable = path.join(nodeDirectory, nodeName);
const indexOptions = { root: os.tmpdir(), dbFile: ':memory:', manual: true };

class FakeConnection extends EventEmitter {
  constructor(message) {
    super();
    if (message) queueMicrotask(() => this.emit('message', message));
  }

  terminate() {
    this.ended = true;
    queueMicrotask(() => this.emit('exit', 0));
  }

  kill() { this.terminate(); }
}

function loadPlugin({ Worker, spawn, nodeInstalled = false, fastTimers = false } = {}) {
  const notices = [];
  const modals = [];
  const obsidian = {
    Notice: class { constructor(message) { notices.push(message); } },
    Modal: class {
      constructor() {
        this.elements = [];
        this.titleEl = { setText: (text) => { this.title = text; } };
        this.contentEl = {
          createEl: (tag, options) => {
            const element = { tag, ...options, addEventListener(name, fn) { this[name] = fn; } };
            this.elements.push(element);
            return tag === 'ol' ? this.contentEl : element;
          },
          createDiv: () => this.contentEl,
          empty() {},
        };
      }
      open() { this.onOpen?.(); modals.push(this); }
      close() { this.closed = true; this.onClose?.(); }
    },
  };
  for (const name of ['Plugin', 'SuggestModal', 'FuzzySuggestModal', 'PluginSettingTab', 'ItemView']) {
    obsidian[name] = class {};
  }
  const scopedProcess = { platform: process.platform, env: { PATH: nodeDirectory } };
  const locals = {
    module: { exports: {} }, process: scopedProcess, Buffer, console,
    setTimeout: fastTimers ? (callback, delay) => setTimeout(callback, Math.min(8, delay)) : setTimeout,
    clearTimeout, setInterval, clearInterval,
    window: { setTimeout, clearTimeout, setInterval, clearInterval },
    require(id) {
      if (id === 'obsidian') return obsidian;
      if (id === 'node:fs' && Worker) return { ...fs, existsSync: (candidate) => nodeInstalled && candidate === nodeExecutable };
      if (id === 'node:worker_threads' && Worker) return { ...require(id), Worker };
      if (id === 'node:child_process' && spawn) return { spawn };
      return require(id);
    },
  };
  vm.runInNewContext(source + '\nmodule.exports.testAccess = { createLargeIndexSupport, ExternalVaultView, ExternalFilesModal, CombinedSwitcherModal };',
    locals, { filename: 'main.js' });
  const Plugin = locals.module.exports;
  const access = Plugin.testAccess;
  return { Plugin, notices, modals, ...access, support: access.createLargeIndexSupport(locals.require) };
}

test('缺少 node:sqlite 时，侧栏、文件管理器和快速切换使用分片索引', async () => {
  class OldRuntime extends FakeConnection { constructor() { super({ fatal: missingSqlite }); } }
  const { Plugin, ExternalVaultView, ExternalFilesModal, CombinedSwitcherModal, notices, modals } = loadPlugin({ Worker: OldRuntime });
  const plugin = new Plugin();
  const layoutCallbacks = [];
  const calls = { watch: 0, warm: 0, refresh: 0, render: 0, stale: 0 };
  const note = { kind: 'md', name: '旧设备', rel: '旧设备.md', abs: '/external/旧设备.md' };
  Object.assign(plugin, {
    settings: { largeLibraryIndex: true },
    app: { workspace: { onLayoutReady: (fn) => layoutCallbacks.push(fn) } },
    externalIndexPath: () => path.join(os.tmpdir(), 'index.json'),
    externalMdDir: () => os.tmpdir(),
    externalAssetDir: () => os.tmpdir(),
    startExternalWatcher: () => { calls.watch++; },
    markIndexStale: () => { calls.stale++; },
    loadExternalEntries: async () => { calls.warm++; await wait(8); return [note]; },
    refreshExternalPanels: () => { calls.refresh++; },
    switcherItems: () => [{ ...note, kind: 'external', lower: note.name, mtime: 0 }],
  });
  plugin.startLargeIndex();
  const failed = plugin._largeIndex;
  const filesModal = new ExternalFilesModal({}, plugin, { mode: 'open' });
  filesModal.query = '旧设备';
  filesModal.render = () => { calls.render++; };
  const switcher = new CombinedSwitcherModal({}, plugin, [], failed);
  try {
    const [suggestions] = await Promise.all([switcher.getSuggestions('旧设备'), filesModal.load()]);
    assert.equal(suggestions[0].kind, 'external');
    assert.equal(suggestions[0].name, note.name);
    assert.equal(filesModal.index, null);
    assert.equal(filesModal.files[0], note);
    assert.equal(filesModal.query, '旧设备');
    assert.equal(plugin.settings.largeLibraryIndex, true);
    assert.equal(plugin._largeIndex, null);
    assert.match(plugin._largeIndexError.message, /node:sqlite/);
    assert.deepEqual(calls, { watch: 1, warm: 1, refresh: 1, render: 1, stale: 1 });
    assert.equal(notices.length, 0);
    assert.equal(modals.length, 0);
    assert.equal(layoutCallbacks.length, 1);
    layoutCallbacks[0]();
    layoutCallbacks[0]();
    assert.equal(modals.length, 1);
    const help = modals[0];
    assert(help.elements.some(({ text }) => /installer version|安装器版本/.test(text)));
    assert.equal(help.elements.find(({ tag }) => tag === 'a').attr.href, 'https://obsidian.md/download');
    help.elements.find(({ tag }) => tag === 'button').click();
    assert.equal(help.closed, true);

    const view = new ExternalVaultView({}, plugin);
    view.listEl = {};
    view.query = '旧设备';
    view.countEl = { setText: (label) => { view.noteCount = label; } };
    view.renderList = () => {};
    await view.refresh();
    assert.equal(view.files[0], note);
    assert.equal(view.query, '旧设备');
    assert.match(view.noteCount, /^1/);
  } finally { plugin.stopLargeIndex(); }
});

test('系统 Node.js 启动失败时仍保留已确认的 SQLite 兼容性错误', async () => {
  class OldRuntime extends FakeConnection { constructor() { super({ fatal: missingSqlite }); } }
  const { support } = loadPlugin({ Worker: OldRuntime, nodeInstalled: true, spawn() {
    throw new Error('access denied');
  } });
  const errors = [];
  const index = support.openIndex(indexOptions, (error) => errors.push(error));
  try {
    await assert.rejects(index.request('status'), /node:sqlite/);
    assert.equal(errors.length, 1);
    assert.equal(support.isRuntimeIssue(errors[0]), true);
    assert.equal(support.isRuntimeIssue(new Error('database disk image is malformed')), false);
  } finally { index.close(); }
});

test('尝试到兼容的系统 Node.js 后，磁盘索引继续服务', async () => {
  class OldRuntime extends FakeConnection { constructor() { super({ fatal: missingSqlite }); } }
  const { support } = loadPlugin({
    Worker: OldRuntime, nodeInstalled: true,
    spawn(executable) {
      assert.equal(executable, nodeExecutable);
      const child = new FakeConnection({ ready: true });
      child.send = ({ id }) => queueMicrotask(() => child.emit('message', { id, value: { count: 17 } }));
      return child;
    },
  });
  const index = support.openIndex(indexOptions, assert.fail);
  try { assert.equal((await index.request('status')).count, 17); }
  finally { index.close(); }
});

test('启动进程没有响应时自动退出探测', async () => {
  let worker;
  class HangingRuntime extends FakeConnection { constructor() { super(); worker = this; } }
  const { support } = loadPlugin({ Worker: HangingRuntime, fastTimers: true });
  const errors = [];
  const index = support.openIndex(indexOptions, (error) => errors.push(error));
  try {
    await assert.rejects(index.request('status'), /startup timed out/);
    assert.equal(errors.length, 1);
    assert.equal(worker.ended, true);
  } finally { index.close(); }
});

for (const [label, signal, errorPattern] of [
  ['查询停止响应', () => {}, /stopped responding/],
  ['数据库变得不可用', (worker) => worker.emit('message', { fatal: 'database disk image is malformed', storage: true }), /malformed/],
  ['进程失联', (worker) => worker.emit('disconnect'), /连接已断开/],
]) {
  test(label + '时只回退一次，并结束所有等待请求', async () => {
    let worker;
    class ReadyRuntime extends FakeConnection {
      constructor() { super({ ready: true }); worker = this; }
      postMessage({ id, method }) {
        if (method === 'status') queueMicrotask(() => this.emit('message', { id, value: { count: 1 } }));
      }
    }
    const { support } = loadPlugin({ Worker: ReadyRuntime, fastTimers: true });
    const errors = [];
    const index = support.openIndex(indexOptions, (error) => errors.push(error));
    try {
      assert.equal((await index.request('status')).count, 1);
      const a = assert.rejects(index.request('search', '好', true, 0, 5), errorPattern);
      const b = assert.rejects(index.request('page', 'n:', 'name-asc', 0, 5), errorPattern);
      signal(worker);
      await Promise.all([a, b]);
      assert.equal(errors.length, 1);
      assert.equal(worker.ended, true);
      await assert.rejects(index.request('status'), errorPattern);
    } finally { index.close(); }
  });
}

test('单个普通查询报错后，仍可继续使用磁盘索引', async () => {
  class ReadyRuntime extends FakeConnection {
    constructor() { super({ ready: true }); }
    postMessage({ id, method }) {
      queueMicrotask(() => this.emit('message', method === 'search'
        ? { id, error: 'database is locked' } : { id, value: { count: 1 } }));
    }
  }
  const { support } = loadPlugin({ Worker: ReadyRuntime });
  const index = support.openIndex(indexOptions, assert.fail);
  try {
    await assert.rejects(index.request('search', '好', true, 0, 5), /locked/);
    assert.equal((await index.request('status')).count, 1);
  } finally { index.close(); }
});

test('可用的 SQLite 运行环境仍能建立索引并检索中文正文', async (t) => {
  try { require('node:sqlite'); }
  catch { t.skip('当前测试机没有 node:sqlite'); return; }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-sqlite-smoke-'));
  fs.writeFileSync(path.join(root, '病例.md'), '# 病例\n监测肺功能和呼吸症状');
  const { support } = loadPlugin();
  const index = support.openIndex({ root, dbFile: ':memory:' });
  try {
    let status;
    for (let attempt = 0; attempt < 100; attempt++) {
      status = await index.request('status');
      if (status.complete) break;
      await wait(10);
    }
    assert.equal(status.complete, true);
    assert.equal((await index.request('search', '肺功', true, 0, 10)).rows[0].name, '病例');
  } finally { index.close(); }
});

test('实际损坏的 SQLite 文件触发回退并保留原始文件', async (t) => {
  try { require('node:sqlite'); }
  catch { t.skip('当前测试机没有 node:sqlite'); return; }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-sqlite-corrupt-'));
  const dbFile = path.join(root, 'index.sqlite');
  const damaged = Buffer.alloc(4096, 7);
  fs.writeFileSync(dbFile, damaged);
  const { support } = loadPlugin();
  const errors = [];
  const index = support.openIndex({ root, dbFile }, (error) => errors.push(error));
  try {
    await assert.rejects(index.request('status'), /not a database|malformed/i);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].storage, true);
    assert.deepEqual(fs.readFileSync(dbFile), damaged);
  } finally { index.close(); }
});
