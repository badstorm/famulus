// famulus init / add: the official names, the old names, the config sections, the base image.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { initProject, officialModuleRange } from '../dist/cli/scaffold';

const core = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-init-'));

test('init with short names writes the @duckpage packages and their sections', () => {
  const dir = path.join(tmp(), 'agent');
  initProject(dir, { modules: ['email', 'odoo', 'chat'], install: false });
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.famulus.modules, ['@duckpage/famulus-pi', '@duckpage/famulus-email', '@duckpage/famulus-odoo', '@duckpage/famulus-chat']);
  assert.equal(pkg.devDependencies['@duckpage/famulus'], `^${core.version}`);
  const config = fs.readFileSync(path.join(dir, 'config', 'config.yaml'), 'utf8');
  for (const section of ['mail:', 'odoo:', 'chat:']) assert.match(config, new RegExp(`^${section}`, 'm'));
});

test('init accepts the old names', () => {
  const dir = path.join(tmp(), 'agent');
  initProject(dir, { modules: ['notify', '@famulus/odoo'], harness: 'none', install: false });
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.famulus.modules, ['@duckpage/famulus-chat', '@duckpage/famulus-odoo']);
});

test('init lists the harness first, once, and adds no config section for it', () => {
  const dir = path.join(tmp(), 'agent');
  initProject(dir, { modules: ['chat', 'pi'], install: false });
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.famulus.modules, ['@duckpage/famulus-pi', '@duckpage/famulus-chat']);
  assert.equal(pkg.dependencies['@duckpage/famulus-pi'], officialModuleRange(core.version));
});

test('the official modules follow the core minor version, not its patch', () => {
  assert.equal(officialModuleRange('0.4.3'), '^0.4.0');
  assert.equal(officialModuleRange('1.2.0'), '^1.2.0');
  assert.equal(officialModuleRange('0.4.0-rc.1'), '^0.4.0-rc.1');
});

test('the project image starts from the published core image at the core version', () => {
  const dir = path.join(tmp(), 'agent');
  initProject(dir, { modules: [], install: false });
  const containerfile = fs.readFileSync(path.join(dir, 'Containerfile'), 'utf8');
  assert.match(containerfile, new RegExp(`^ARG FAMULUS_IMAGE=ghcr\\.io/duckpage/famulus:${core.version.replace(/\./g, '\\.')}$`, 'm'));
});

test('--modules-from names both folders it looked for', () => {
  const dir = path.join(tmp(), 'agent');
  const empty = tmp();
  assert.throws(
    () => initProject(dir, { modules: ['chat'], harness: 'none', modulesFrom: empty, install: false }),
    (err: any) => err.message.includes(`${path.sep}chat`) && err.message.includes(`${path.sep}famulus-chat`),
  );
});
