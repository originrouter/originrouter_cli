import { HeadlessCredentialVault } from './headlessCredentialVault.js';

// SSH secrets live in the operating system's persistent credential store.
// Linux must use Secret Service explicitly: the library's default fallback to
// the kernel keyring loses credentials after reboot, which is unsafe to present
// as persistent configuration for unattended servers.
const SERVICE = 'com.originrouter.ssh-environments.v1';

const LOCKED_ERROR_RE = /-25308|interaction is not allowed|\blocked\b|org\.freedesktop\.Secret/i;

export function classifyKeyringError(error) {
  const message = String(error?.message || error || '');
  if (LOCKED_ERROR_RE.test(message)) {
    const hint = process.platform === 'darwin'
      ? 'The target Mac screen or Keychain is locked. Unlock it and try again.'
      : process.platform === 'linux'
        ? 'The desktop keyring (Secret Service) is locked or unavailable. Unlock it or configure ORIGINROUTER_SSH_VAULT_KEY_FILE.'
        : 'Persistent system credential storage is locked. Unlock it and try again.';
    return Object.assign(new Error(hint), { code: 'REMOTE_ENV_SECRET_STORE_LOCKED', cause: error });
  }
  return Object.assign(new Error('Persistent system credential storage is unavailable.'), {
    code: 'REMOTE_ENV_SECRET_STORE_UNAVAILABLE',
    cause: error,
  });
}

function credentialMissing(message = 'Saved credentials for this host are missing. Re-save credentials and try again.') {
  return Object.assign(new Error(message), { code: 'REMOTE_ENV_CREDENTIAL_MISSING' });
}

export class SystemCredentialVault {
  constructor({ Entry = null } = {}) { this.Entry = Entry; }
  identity() { return 'system-v1'; }
  async entry(key) {
    try {
      const Entry = this.Entry || (await import('@napi-rs/keyring')).AsyncEntry;
      return new Entry(SERVICE, key, {linux:{store:'secret-service'}});
    } catch (error) {
      throw classifyKeyringError(error);
    }
  }
  async put(key, value) {
    const entry = await this.entry(key);
    try {
      await entry.setPassword(JSON.stringify(value));
    } catch (error) {
      throw classifyKeyringError(error);
    }
  }
  async get(key) {
    const entry = await this.entry(key);
    let value;
    try {
      value = await entry.getPassword();
    } catch (error) {
      throw classifyKeyringError(error);
    }
    if (value == null) throw credentialMissing();
    let parsed;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw credentialMissing('Saved credentials for this host are invalid. Re-save credentials and try again.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw credentialMissing('Saved credentials for this host are invalid. Re-save credentials and try again.');
    }
    return parsed;
  }
  async remove(key) {
    const entry = await this.entry(key);
    try {
      return await entry.deleteCredential();
    } catch (error) {
      throw classifyKeyringError(error);
    }
  }
}

export function createCredentialVault({stateDir, env = process.env} = {}) {
  const keyFile = String(env.ORIGINROUTER_SSH_VAULT_KEY_FILE || '').trim();
  return keyFile ? new HeadlessCredentialVault({stateDir,keyFile}) : new SystemCredentialVault();
}
