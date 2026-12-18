// Loading ESM-only packages from this CommonJS build.
import * as fs from 'fs';
import * as path from 'path';

/** The ESM entry of `pkg`, found by walking up from `fromDir` to its node_modules/<pkg>/package.json. */
export function resolveEsmEntry(pkg: string, fromDir: string = __dirname): string {
  let dir = fromDir;
  for (let i = 0; i < 10; i++) {
    const pkgJson = path.join(dir, 'node_modules', pkg, 'package.json');
    if (fs.existsSync(pkgJson)) {
      const meta = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
      const exp = meta.exports;
      let entry: string | undefined;
      if (exp && typeof exp !== 'string') {
        const root = exp['.'];
        if (typeof root === 'string') entry = root;
        else if (root && typeof root === 'object') entry = root.import || root.default;
      } else if (typeof exp === 'string') {
        entry = exp;
      }
      entry = entry || meta.main;
      if (!entry) throw new Error(`Package ${pkg}: no entry point`);
      return path.join(dir, 'node_modules', pkg, entry);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Package ${pkg} not found in node_modules above ${fromDir}`);
}

let _dynamicImport: ((u: string) => Promise<any>) | null = null;

/** A real import(): TypeScript with module=commonjs would turn import() into require(), which ESM-only packages refuse. */
export function getDynamicImport(): (u: string) => Promise<any> {
  if (!_dynamicImport) _dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<any>;
  return _dynamicImport;
}
