import crypto from 'node:crypto';
import readline from 'node:readline';

const DEFAULT_OWNER_EMAIL = 'fatormajohn999@gmail.com';

function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main() {
  const argPassword = process.argv[2];
  const password = argPassword || (await promptHidden('Enter owner password to hash (min 12 chars recommended): '));
  if (!password || password.length < 8) {
    console.error('Error: Password must be at least 8 characters.');
    process.exit(1);
  }

  const passwordHash = hashPasswordScrypt(password);
  const totpEncryptionKey = crypto.randomBytes(32).toString('hex');
  const sessionSecret = crypto.randomBytes(48).toString('hex');

  console.log('\n# Copy these environment variables into Render -> Environment:');
  console.log(`DEV_OWNER_EMAIL=${DEFAULT_OWNER_EMAIL}`);
  console.log(`DEV_OWNER_PASSWORD_HASH=${passwordHash}`);
  console.log(`DEV_TOTP_ENCRYPTION_KEY=${totpEncryptionKey}`);
  console.log(`DEV_SESSION_SECRET=${sessionSecret}`);
  console.log('# Optional if Render Persistent Disk is attached (e.g. /var/data):');
  console.log('# DEV_STATE_DIR=/var/data/omnidrop-dev');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
