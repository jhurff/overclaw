#!/usr/bin/env node
'use strict';
/**
 * Set or change an OverClaw dashboard login.
 *
 *   npm run set-password -- <username>            prompt (hidden) and save
 *   npm run set-password -- --delete <username>   remove a login and its sessions
 *
 * Only a bcrypt hash is written, to the users table in brain.db (data/ is
 * gitignored; BRAIN_DB_PATH overrides the location). Changing a password signs
 * that user out everywhere. When stdin is not a terminal the password is read
 * from the first line of stdin (for scripted setup); nothing is echoed.
 */
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const bcrypt = require('bcrypt');
const BrainStore = require('../lib/BrainStore');

const MIN_LEN = 12;
const DB = process.env.BRAIN_DB_PATH || path.join(__dirname, '..', 'data', 'brain.db');

function usage(code) {
  console.error('Usage: npm run set-password -- <username>\n       npm run set-password -- --delete <username>');
  process.exit(code);
}

function askHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error('not a tty'));
    process.stdout.write(prompt);
    let buf = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n' || c === '\u0004') {
          stdin.setRawMode(false); stdin.pause(); stdin.removeListener('data', onData);
          process.stdout.write('\n');
          return resolve(buf);
        }
        if (c === '\u0003') { stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') { buf = buf.slice(0, -1); continue; }
        buf += c;
      }
    };
    stdin.on('data', onData);
  });
}

function readStdinLine() {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    let done = false;
    rl.on('line', (line) => { if (!done) { done = true; rl.close(); resolve(line); } });
    rl.on('close', () => { if (!done) resolve(''); });
  });
}

async function main() {
  const args = process.argv.slice(2);
  const del = args[0] === '--delete';
  const username = String(del ? args[1] : args[0] || '').trim();
  if (!username || username.startsWith('-')) usage(2);
  if (!/^[A-Za-z0-9._@-]{2,64}$/.test(username)) {
    console.error('Username may use letters, digits, dot, dash, underscore and @ (2 to 64 chars).');
    process.exit(2);
  }

  const store = new BrainStore(DB);
  try {
    const existing = store.getUserByUsername(username);
    if (del) {
      if (!existing) { console.log(`No login named ${username}.`); return; }
      store.deleteUser(existing.id);
      console.log(`Removed login ${username} and signed it out everywhere. Logins left: ${store.countUsers()}.`);
      return;
    }

    let pw;
    if (process.stdin.isTTY) {
      pw = await askHidden(`New password for ${username}: `);
      const again = await askHidden('Repeat it: ');
      if (pw !== again) { console.error('Passwords did not match. Nothing changed.'); process.exit(1); }
    } else {
      pw = await readStdinLine();
    }
    if (pw.length < MIN_LEN) { console.error(`Use at least ${MIN_LEN} characters. Nothing changed.`); process.exit(1); }

    const hash = await bcrypt.hash(pw, 12);
    pw = null;
    if (existing) {
      store.setUserPassword(existing.id, hash);
      const n = store.deleteSessionsForUser(existing.id);
      console.log(`Password updated for ${username}. Signed out ${n} existing session(s).`);
    } else {
      store.createUser({ id: 'user-' + crypto.randomBytes(6).toString('hex'), username, passwordHash: hash, role: 'admin' });
      console.log(`Created admin login ${username}.`);
    }
    console.log('No restart needed. Sign in at /login.');
  } finally {
    store.close();
  }
}

main().catch((err) => { console.error('set-password failed: ' + err.message); process.exit(1); });
