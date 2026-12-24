// Gets the private admin panel ready on this computer:
//
//   npm run admin:setup
//
// Makes the panel's secret address and keys, saves them in .env (which git ignores) and prints the
// address. The username and password are chosen on the page itself, the first time it is opened.
// Running it again changes nothing. `-- --new-address` makes a new address and signs everyone out.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env');
let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
const saved = (name: string) => new RegExp(`^${name}=(.+)$`, 'm').exec(text)?.[1].trim().replace(/^"(.*)"$/, '$1');

function set(name: string, value: string) {
  const line = `${name}=${value}`;
  const existing = new RegExp(`^${name}=.*$`, 'm');
  text = existing.test(text) ? text.replace(existing, () => line) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
}

const renew = process.argv.includes('--new-address');
if (renew || !saved('PARIDHI_ADMIN_DOOR')) set('PARIDHI_ADMIN_DOOR', `desk-${crypto.randomBytes(9).toString('hex')}`);
if (renew || !saved('PARIDHI_ADMIN_SESSION_SECRET')) set('PARIDHI_ADMIN_SESSION_SECRET', crypto.randomBytes(32).toString('base64url'));
// Never replaced once set: a new key could not read the camera logins already saved.
if (!saved('PARIDHI_CAMERA_KEY')) set('PARIDHI_CAMERA_KEY', crypto.randomBytes(32).toString('base64'));
fs.writeFileSync(file, text, { mode: 0o600 });

console.log('The admin panel is ready on this computer. Start the server with "npm start", then open:');
console.log(`\n  http://localhost:${saved('PORT') ?? 4000}/${saved('PARIDHI_ADMIN_DOOR')}\n`);
console.log('Keep this address to yourself. It is the only way to the sign-in page.');
