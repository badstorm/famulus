// The files of a workspace, as the client API shows them: what a run wrote, a folder, one file to download, and the
// files sent with a request. Everything stays inside the workspace: a path that leaves it, also through a symlink,
// is refused. Hidden files (the harness sessions in .famulus) and the workspace's memory are not shown.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { HarnessAttachment } from '../types/harness';
import { HISTORY_FILE, NOTES_FILE } from './memory';

export interface WorkspaceFile {
  /** Relative to the workspace, with forward slashes. */
  path: string;
  name: string;
  size: number;
  modifiedAt: Date;
}

export interface FolderEntry extends WorkspaceFile {
  type: 'file' | 'dir';
}

/** A file sent with a request: base64 data, as the harness takes images. */
export interface Upload {
  name: string;
  mimeType?: string;
  data: string;
}

/** The most the files sent with one request may weigh, decoded. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

// The workspace's own files, kept by the core: not what a run produced.
const MEMORY_FILES = new Set([HISTORY_FILE, NOTES_FILE, 'AGENTS.md']);
const MAX_WALK = 5000;
// A file written right after the run ended (the harness flushing) still belongs to it.
const AFTER_END_MS = 5000;

const hidden = (rel: string) => rel.split('/').some((part) => part.startsWith('.'));
const toRel = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join('/');

/** The real path of `rel` inside the workspace, or null when it leaves it, is hidden or does not exist. */
export function resolveInside(workspacePath: string, rel: string): string | null {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean && hidden(clean)) return null;
  try {
    const root = fs.realpathSync(workspacePath);
    const real = fs.realpathSync(path.resolve(root, clean));
    if (real !== root && !real.startsWith(root + path.sep)) return null;
    return real;
  } catch {
    return null;
  }
}

function walk(root: string, dir: string, out: WorkspaceFile[], budget: { left: number }): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (budget.left-- <= 0) return;
    if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      walk(root, abs, out, budget);
    } else if (e.isFile()) {
      const rel = toRel(root, abs);
      if (MEMORY_FILES.has(rel)) continue;
      const st = fs.statSync(abs);
      out.push({ path: rel, name: e.name, size: st.size, modifiedAt: st.mtime });
    }
  }
}

/** Every file of a workspace, hidden ones and its memory left out: walk it once to look at several of its runs. */
export function workspaceFiles(workspacePath: string): WorkspaceFile[] {
  const root = resolveInside(workspacePath, '');
  if (!root) return [];
  const all: WorkspaceFile[] = [];
  walk(root, root, all, { left: MAX_WALK });
  return all;
}

// The files sent with a request or a follow-up (see uploadFolder): always input, whatever their time says.
const UPLOADED = /^(request|follow-up)-\d{8}T\d{6}-[0-9a-f]{4}\/attachments\//;

/**
 * The files a run wrote: anywhere in its workspace (the agent works from its root), modified after the run's creation
 * and up to just after its end. What a module put there before queueing it (an email and its attachments, the files
 * sent with a request) is input, not output. A file's time can be a few milliseconds off the clock either way, so the
 * files sent with a request or a follow-up are left out by their folder, not by their time. `all` is the workspace's
 * files, when they were read already.
 */
export function runWrittenFiles(workspacePath: string, run: { createdAt: Date; finishedAt: Date | null }, all?: WorkspaceFile[]): WorkspaceFile[] {
  all ??= workspaceFiles(workspacePath);
  const from = run.createdAt.getTime();
  const to = run.finishedAt ? run.finishedAt.getTime() + AFTER_END_MS : Infinity;
  return all
    .filter((f) => !UPLOADED.test(f.path) && f.modifiedAt.getTime() > from && f.modifiedAt.getTime() <= to)
    .sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
}

/** One folder of the workspace: its files and folders, hidden ones left out; null when it is not a folder in it. */
export function listFolder(workspacePath: string, rel: string): FolderEntry[] | null {
  const root = resolveInside(workspacePath, '');
  const dir = resolveInside(workspacePath, rel);
  if (!root || !dir || !fs.statSync(dir).isDirectory()) return null;
  const out: FolderEntry[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const abs = path.join(dir, e.name);
    const real = resolveInside(workspacePath, toRel(root, abs));
    if (!real) continue;
    const st = fs.statSync(real);
    out.push({ path: toRel(root, abs), name: e.name, type: st.isDirectory() ? 'dir' : 'file', size: st.isDirectory() ? 0 : st.size, modifiedAt: st.mtime });
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.json': 'application/json', '.html': 'text/plain; charset=utf-8',
  '.xml': 'application/xml', '.zip': 'application/zip', '.eml': 'message/rfc822',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.odt': 'application/vnd.oasis.opendocument.text', '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
};

/** The content type a download is sent with. HTML goes as text: it is never rendered from the agent's origin. */
export function mimeOf(file: string): string {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

/** A name safe to write: no folders, no leading dot, nothing a filesystem dislikes. */
export function safeName(name: string): string {
  const base = path.basename(String(name || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  return base.slice(0, 200) || 'file';
}

export class UploadError extends Error {}

/**
 * Saves the files sent with a request into `dir` (made if missing), never over an existing file. Returns their paths
 * relative to the workspace, and the images, which the harness also gets as images.
 */
export function saveUploads(workspacePath: string, dir: string, uploads: Upload[]): { saved: string[]; images: HarnessAttachment[] } {
  if (!Array.isArray(uploads)) throw new UploadError('attachments must be a list of { name, mimeType, data }');
  const decoded = uploads.map((u, i) => {
    if (!u || typeof u.data !== 'string' || !u.data) throw new UploadError(`attachment ${i + 1} has no data (base64)`);
    const data = Buffer.from(u.data.replace(/^data:[^;,]*;base64,/, ''), 'base64');
    return { name: safeName(u.name || `file-${i + 1}`), mimeType: String(u.mimeType || mimeOf(u.name || '')), data };
  });
  const total = decoded.reduce((n, u) => n + u.data.length, 0);
  if (total > MAX_UPLOAD_BYTES) throw new UploadError(`attachments weigh ${Math.round(total / 1048576)} MB: at most ${MAX_UPLOAD_BYTES / 1048576} MB`);
  const root = resolveInside(workspacePath, '');
  if (!root) throw new UploadError('the workspace folder is missing');
  const target = path.resolve(root, dir);
  if (target !== root && !target.startsWith(root + path.sep)) throw new UploadError('attachments go inside the workspace');
  fs.mkdirSync(target, { recursive: true });
  const saved: string[] = [];
  const images: HarnessAttachment[] = [];
  for (const u of decoded) {
    const ext = path.extname(u.name);
    const stem = u.name.slice(0, u.name.length - ext.length);
    let name = u.name;
    for (let n = 2; fs.existsSync(path.join(target, name)); n++) name = `${stem}-${n}${ext}`;
    fs.writeFileSync(path.join(target, name), u.data, { flag: 'wx' });
    saved.push(toRel(root, path.join(target, name)));
    if (u.mimeType.startsWith('image/')) images.push({ mimeType: u.mimeType, data: u.data.toString('base64'), name });
  }
  return { saved, images };
}

/** A new folder's name for files sent with a request or a follow-up: `<kind>-<UTC time>-<4 hex>`. */
export function uploadFolder(kind: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  return `${kind}-${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

/** The lines a prompt gets about the files sent with it. */
export function uploadsNote(saved: string[]): string {
  return saved.length ? `\n\nFiles sent with this request (in the workspace): ${saved.map((s) => `\`${s}\``).join(', ')}.` : '';
}
