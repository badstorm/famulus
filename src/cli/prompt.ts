// Terminal input for the CLI: a line, a secret without echo, the first line of stdin, a text in $EDITOR.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';

/** A line from the terminal. */
export function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/** A line typed without echo (a password). */
export function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    const out = rl as any;
    const write = out._writeToOutput?.bind(out);
    out._writeToOutput = (text: string) => { if (!out.muted) write?.(text); };
    rl.question(question, (answer) => {
      rl.close();
      process.stderr.write('\n');
      resolve(answer);
    });
    out.muted = true;
  });
}

/** The first line of stdin, for scripts. */
export async function readStdinLine(): Promise<string> {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.split(/\r?\n/)[0] || '';
}

/** A secret: typed twice without echo on a terminal (once with `once`), else the first line of stdin. */
export async function readSecret(label: string, once = false): Promise<string> {
  if (!process.stdin.isTTY) return readStdinLine();
  const value = await askHidden(`${label}: `);
  if (!once && (await askHidden('Again: ')) !== value) throw new Error('the two values differ');
  return value;
}

/** Opens `text` in $VISUAL/$EDITOR (vi by default) and returns what was saved. */
export function editText(text: string, suffix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'famulus-'));
  const file = path.join(dir, `edit${suffix}`);
  try {
    fs.writeFileSync(file, text, { mode: 0o600 });
    const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
    const res = spawnSync(editor, [file], { stdio: 'inherit', shell: /\s/.test(editor) });
    if (res.status !== 0) throw new Error(`${editor} exited with ${res.status ?? res.signal}`);
    return fs.readFileSync(file, 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
