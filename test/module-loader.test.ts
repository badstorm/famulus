// Modules always get the running core, under its name and its old one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installCoreAlias, orderByDependencies } from '../dist/core/module-loader';

test('@duckpage/famulus and @famulus/core resolve to the running core', () => {
  installCoreAlias();
  const running = require('../dist/index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-alias-'));
  const file = path.join(dir, 'mod.js');
  fs.writeFileSync(file, `module.exports = {
    current: require('@duckpage/famulus'),
    old: require('@famulus/core'),
    sub: require('@duckpage/famulus/dist/consult/guard'),
  };`);
  const mod = require(file);
  assert.equal(mod.current, running);
  assert.equal(mod.old, running);
  assert.equal(typeof mod.sub.checkQuestion, 'function');
});

test('modules come after what they depend on', () => {
  const m = (name: string, dependsOn: string[] = []) => ({ name, dependsOn }) as any;
  const order = orderByDependencies([m('assistant', ['imap']), m('chat'), m('imap', ['database']), m('database')]).map((x) => x.name);
  assert.ok(order.indexOf('database') < order.indexOf('imap'));
  assert.ok(order.indexOf('imap') < order.indexOf('assistant'));
  assert.equal(order.length, 4);
});

test('a dependency cycle does not loop', () => {
  const m = (name: string, dependsOn: string[]) => ({ name, dependsOn }) as any;
  assert.equal(orderByDependencies([m('a', ['b']), m('b', ['a'])]).length, 2);
});

test('a module written for the Web UI is not loaded; one with a config section and actions is', () => {
  const { loadModuleSources } = require('../dist/core/module-loader');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-legacy-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'legacy-pack', main: 'index.js' }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports.MODULES = [
    { name: 'old', setup() {}, configTabs: [{ id: 'old', section: 'old', fields: [] }] },
    { name: 'pages', setup() {}, webui() {} },
    { name: 'fresh', setup() {}, configSection: { section: 'fresh', title: 'Fresh', schema: { type: 'object' } }, actions: {} },
  ];`);
  const process_cwd = process.cwd();
  process.chdir(dir);
  try {
    const names = loadModuleSources({ modules: [dir] }).flatMap((s: any) => s.modules.map((m: any) => m.name));
    assert.ok(names.includes('fresh'));
    assert.ok(!names.includes('old') && !names.includes('pages'), names.join(','));
  } finally {
    process.chdir(process_cwd);
  }
});
