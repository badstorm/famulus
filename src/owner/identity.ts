// The instance's identity: an Ed25519 key pair made on first start in DATA_DIR/owner/identity.json. Its public key
// (base64url, 43 characters) is the instance id; a linked instance (famulus-link) checks what this one signs.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { dataDir } from '../utils/data-path';

export interface InstanceIdentity {
  /** The public key, base64url of its 32 raw bytes: the instance id. */
  id: string;
  createdAt: string;
}

interface Stored extends InstanceIdentity {
  privateKey: string;
}

export function identityFile(): string {
  return path.join(dataDir(), 'owner', 'identity.json');
}

let cached: { file: string; stored: Stored } | null = null;

function load(): Stored {
  const file = identityFile();
  if (cached?.file === file) return cached.stored;
  let stored: Stored;
  try {
    stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!stored.id || !stored.privateKey) throw new Error('incomplete');
  } catch (exc: any) {
    if (fs.existsSync(file)) throw new Error(`${file} is not a valid identity (${exc?.message || exc}): move it away to make a new one`);
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const raw = publicKey.export({ format: 'jwk' }).x as string;
    stored = {
      id: raw,
      createdAt: new Date().toISOString(),
      privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(stored, null, 2), { mode: 0o600, flag: 'wx' });
  }
  cached = { file, stored };
  return stored;
}

/** The instance's identity, made on first use. */
export function instanceIdentity(): InstanceIdentity {
  const { id, createdAt } = load();
  return { id, createdAt };
}

/** The instance's Ed25519 signature of `data`, base64url. */
export function signIdentity(data: Buffer | string): string {
  const key = crypto.createPrivateKey(load().privateKey);
  return crypto.sign(null, Buffer.from(data), key).toString('base64url');
}

/** Whether `signature` of `data` was made by the instance whose id is `id`. */
export function verifyIdentity(id: string, data: Buffer | string, signature: string): boolean {
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: id }, format: 'jwk' });
    return crypto.verify(null, Buffer.from(data), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}
