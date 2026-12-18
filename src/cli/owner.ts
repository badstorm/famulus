// `famulus owner password`: sets the owner's password, which gives out the device tokens of the client API.
import { OwnerPassword, ownerPasswordFile } from '../owner/password';
import { readSecret } from './prompt';

export async function setOwnerPassword(): Promise<void> {
  new OwnerPassword().set(await readSecret('New password'));
  console.log(`Password saved in ${ownerPasswordFile()}. Devices get a token with it (famulus login, or POST /api/v1/auth/token).`);
}
