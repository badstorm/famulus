// `famulus owner password`: sets the owner's password, which gives out the device tokens of the client API.
// Typed twice without echo on a terminal, else read from the first line of stdin (for scripts).
import * as readline from 'readline';
import { OwnerPassword, ownerPasswordFile } from '../owner/password';

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const output = rl as any;
    const write = output._writeToOutput?.bind(output);
    output._writeToOutput = (text: string) => { if (!output.muted) write?.(text); };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    output.muted = true;
  });
}

async function readStdinLine(): Promise<string> {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.split(/\r?\n/)[0] || '';
}

export async function setOwnerPassword(): Promise<void> {
  let password: string;
  if (process.stdin.isTTY) {
    password = await askHidden('New password: ');
    if ((await askHidden('Again: ')) !== password) throw new Error('the two passwords differ');
  } else {
    password = await readStdinLine();
  }
  new OwnerPassword().set(password);
  console.log(`Password saved in ${ownerPasswordFile()}. Devices get a token with it (POST /api/v1/auth/token).`);
}
