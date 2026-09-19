#!/usr/bin/env node
'use strict';

/**
 * Create a valid local `app/data/secrets.json` for development.
 *
 * The VPS helper (`deploy/setup-secrets-vps.sh`) needs root and /opt/brankas,
 * so it cannot be used to get a laptop running. Copying
 * `secrets.example.json` cannot work either: that file documents the shape,
 * and the placeholders are not a real bcrypt hash or a real wrapped key.
 *
 * Usage:
 *   node scripts/init-secrets.js                 # prompts for a password
 *   VAULT_PASSWORD=... node scripts/init-secrets.js --force
 *
 * Never run this against a production data directory — a new data key makes
 * every previously uploaded file unreadable.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const bcrypt = require('bcryptjs');
const { wrapDataKey } = require('../app/key-wrap');

// Keep in sync with app/server.js BCRYPT_ROUNDS and deploy/setup-secrets-vps.sh.
const BCRYPT_ROUNDS = 14;
const MIN_PASSWORD_LENGTH = 8;

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'app', 'data');
const SECRETS_PATH = path.join(DATA_DIR, 'secrets.json');

/** Read a password without echoing it to the terminal. */
function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('No TTY available — set VAULT_PASSWORD instead.'));
      return;
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const onData = (char) => {
      if (['\n', '\r', '\u0004'].includes(String(char))) return;
      readline.moveCursor(process.stdout, -1, 0);
      readline.clearLine(process.stdout, 1);
      process.stdout.write('*');
    };

    process.stdin.on('data', onData);
    rl.question(question, (answer) => {
      process.stdin.removeListener('data', onData);
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function main() {
  const force = process.argv.includes('--force');

  if (fs.existsSync(SECRETS_PATH) && !force) {
    console.error(`Refusing to overwrite ${path.relative(ROOT, SECRETS_PATH)}.`);
    console.error('A new data key would make existing uploads unreadable.');
    console.error('Back it up first, then re-run with --force.');
    process.exitCode = 1;
    return;
  }

  const password = process.env.VAULT_PASSWORD || (await promptHidden('Master password: '));

  if (!password || password.length < MIN_PASSWORD_LENGTH) {
    console.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    process.exitCode = 1;
    return;
  }

  if (!process.env.VAULT_PASSWORD) {
    const again = await promptHidden('Repeat password:  ');
    if (again !== password) {
      console.error('Passwords do not match.');
      process.exitCode = 1;
      return;
    }
  }

  const now = new Date().toISOString();
  const wrapped = await wrapDataKey(password, crypto.randomBytes(32));

  const secrets = {
    passwordHash: bcrypt.hashSync(password, BCRYPT_ROUNDS),
    sessionSecret: crypto.randomBytes(32).toString('hex'),
    ...wrapped,
    totpEnabled: false,
    totpSecret: null,
    passkeys: [],
    webauthnUserId: null,
    dataKeyCreatedAt: now,
    dataKeyWrappedAt: now,
    createdAt: now,
  };

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SECRETS_PATH, JSON.stringify(secrets, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });

  console.log(`Wrote ${path.relative(ROOT, SECRETS_PATH)} (mode 0600, bcrypt rounds ${BCRYPT_ROUNDS}).`);
  console.log('Start the app with: npm start  →  http://127.0.0.1:3002');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
