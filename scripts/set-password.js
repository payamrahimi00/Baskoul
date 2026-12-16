'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const root = path.join(__dirname, '..');
const envPath = path.join(root, '.env');
const envExamplePath = path.join(root, '.env.example');
const usersPath = path.join(root, 'data', 'users.json');
const interactive = Boolean(process.stdin.isTTY);
const pipedAnswers = interactive ? [] : fs.readFileSync(0, 'utf8').split(/\r?\n/);
const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
let answerIndex = 0;

function readLines(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
}

function valueFrom(lines, key, fallback) {
  const line = lines.find(item => item.trim().startsWith(`${key}=`));
  if (!line) return fallback;
  const value = line.slice(line.indexOf('=') + 1).trim();
  if (value.startsWith('"') && value.endsWith('"')) return JSON.parse(value);
  return value.replace(/^(['"])(.*)\1$/, '$2');
}

function setValue(lines, key, value) {
  const index = lines.findIndex(line => line.trim().startsWith(`${key}=`));
  const entry = `${key}=${JSON.stringify(value)}`;
  if (index >= 0) lines[index] = entry;
  else lines.push(entry);
}

function ask(question, options) {
  if (!interactive) {
    process.stdout.write(question);
    return Promise.resolve(pipedAnswers[answerIndex++] || '');
  }
  return new Promise(resolve => rl.question(question, options || {}, resolve));
}

async function passwordHash(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `${salt.toString('hex')}$${key.toString('hex')}`;
}

async function saveUserPassword(username, role, previousUsername, password) {
  if (!fs.existsSync(usersPath)) return;

  const rawUsers = fs.readFileSync(usersPath, 'utf8');
  const users = JSON.parse(rawUsers);
  if (!Array.isArray(users)) throw new Error('data/users.json must contain a JSON array.');
  if (!users.length) return;

  let account = users.find(user => user.username === username && user.role === role)
    || users.find(user => user.role === role && (user.username === previousUsername || user.id === `env-${role}`));
  if (!account) {
    account = users.find(user => user.username === username);
    if (account && account.role !== role) throw new Error('That username already belongs to a different role.');
  }
  if (account) {
    account.username = username;
    account.passwordHash = await passwordHash(password);
    account.active = true;
  } else {
    users.push({
      id: crypto.randomUUID(),
      username,
      role,
      active: true,
      createdAt: new Date().toISOString(),
      passwordHash: await passwordHash(password)
    });
  }

  const temporaryPath = `${usersPath}.tmp`;
  fs.writeFileSync(temporaryPath, JSON.stringify(users, null, 2), 'utf8');
  fs.renameSync(temporaryPath, usersPath);
}

(async () => {
  const roleAnswer = (await ask('Role (admin/viewer) [admin]: ')).trim().toLowerCase();
  const role = roleAnswer || 'admin';
  if (role !== 'admin' && role !== 'viewer') throw new Error('Role must be admin or viewer.');

  const usernameKey = role === 'admin' ? 'ADMIN_USERNAME' : 'VIEWER_USERNAME';
  const passwordKey = role === 'admin' ? 'ADMIN_PASSWORD' : 'VIEWER_PASSWORD';
  let envLines = readLines(envPath);
  if (!envLines.length) envLines = readLines(envExamplePath);
  const defaultUsername = role === 'admin' ? 'admin' : 'viewer';
  const previousUsername = valueFrom(envLines, usernameKey, defaultUsername);
  const username = (await ask(`Username [${previousUsername}]: `)).trim() || previousUsername;
  const password = await ask('New password (minimum 10 characters): ', { hideEchoBack: Boolean(process.stdin.isTTY) });
  console.log();

  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) throw new Error('Username must be 3-32 characters and use only letters, numbers, dots, underscores or hyphens.');
  if (password.length < 10) throw new Error('Password must be at least 10 characters.');

  await saveUserPassword(username, role, previousUsername, password);
  setValue(envLines, usernameKey, username);
  setValue(envLines, passwordKey, password);
  fs.writeFileSync(envPath, `${envLines.filter(Boolean).join('\n').trim()}\n`, { encoding: 'utf8', mode: 0o600 });

  console.log(`${role} password updated. Restart the server before logging in.`);
})().catch(error => {
  console.error(`Error: ${error.message}`);
  process.exitCode = 1;
}).finally(() => { if (rl) rl.close(); });
