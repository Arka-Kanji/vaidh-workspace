import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
export const STORAGE_DIR = process.env.STORAGE_DIR
  ? path.resolve(process.env.STORAGE_DIR)
  : path.join(DATA_DIR, 'encrypted_files');

const KEY_FILE = path.join(DATA_DIR, '.master.key');

let cachedMasterKey: Buffer | null = null;

function ensureDir(dir: string) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

export function getMasterKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;

  const envKey = process.env.FILE_ENCRYPTION_KEY?.trim();
  if (envKey) {
    if (/^[0-9a-fA-F]{64}$/.test(envKey)) {
      cachedMasterKey = Buffer.from(envKey, 'hex');
      return cachedMasterKey;
    }
    // Derive a 32-byte key if user passed a passphrase
    cachedMasterKey = crypto.scryptSync(envKey, 'vaidh-workspace-file-key-v1', 32);
    return cachedMasterKey;
  }

  ensureDir(DATA_DIR);
  if (fs.existsSync(KEY_FILE)) {
    const raw = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      cachedMasterKey = Buffer.from(raw, 'hex');
      return cachedMasterKey;
    }
  }

  // Auto-generate local 256-bit key for local prototype setup (0600 permissions)
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(KEY_FILE, generated.toString('hex'), { mode: 0o600 });
  cachedMasterKey = generated;
  return cachedMasterKey;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const stored = Buffer.from(keyHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function sanitizeFileKey(rawKey: string): string {
  // Strict allowlist to prevent path traversal
  const cleaned = path.basename(rawKey).replace(/[^a-zA-Z0-9._-]/g, '');
  if (!cleaned || cleaned !== rawKey) {
    throw new Error('Invalid encrypted blob key');
  }
  return cleaned;
}

function resolveBlobPath(blobKey: string): string {
  const safeKey = sanitizeFileKey(blobKey);
  ensureDir(STORAGE_DIR);
  const resolved = path.resolve(STORAGE_DIR, safeKey);
  if (!resolved.startsWith(STORAGE_DIR + path.sep)) {
    throw new Error('Path traversal rejected');
  }
  return resolved;
}

/**
 * Encrypts raw bytes using AES-256-GCM with a unique per-file Data Encryption Key (DEK)
 * wrapped by the master key (envelope encryption).
 * Stored binary format:
 *   [4 bytes magic "VGCM"]
 *   [12 bytes dekIv][16 bytes dekTag][32 bytes wrappedDek]
 *   [12 bytes dataIv][16 bytes dataTag][ciphertext...]
 */
export function encryptAndStoreFile(buffer: Buffer, preferredId?: string): {
  blobKey: string;
  sha256: string;
  sizeBytes: number;
} {
  ensureDir(STORAGE_DIR);
  const masterKey = getMasterKey();
  const dek = crypto.randomBytes(32);

  // Wrap DEK with master key
  const dekIv = crypto.randomBytes(12);
  const dekCipher = crypto.createCipheriv('aes-256-gcm', masterKey, dekIv);
  const wrappedDek = Buffer.concat([dekCipher.update(dek), dekCipher.final()]);
  const dekTag = dekCipher.getAuthTag();

  // Encrypt file payload with DEK
  const dataIv = crypto.randomBytes(12);
  const dataCipher = crypto.createCipheriv('aes-256-gcm', dek, dataIv);
  const ciphertext = Buffer.concat([dataCipher.update(buffer), dataCipher.final()]);
  const dataTag = dataCipher.getAuthTag();

  const header = Buffer.from('VGCM', 'ascii');
  const envelope = Buffer.concat([
    header,
    dekIv,
    dekTag,
    wrappedDek,
    dataIv,
    dataTag,
    ciphertext,
  ]);

  const blobKey = `${preferredId ? preferredId.replace(/[^a-zA-Z0-9_-]/g, '') : crypto.randomUUID()}.enc`;
  const targetPath = resolveBlobPath(blobKey);
  const tmpPath = `${targetPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, envelope, { mode: 0o600 });
  fs.renameSync(tmpPath, targetPath);

  return {
    blobKey,
    sha256: sha256Hex(buffer),
    sizeBytes: buffer.length,
  };
}

export function decryptStoredFile(blobKey: string): Buffer {
  const targetPath = resolveBlobPath(blobKey);
  if (!fs.existsSync(targetPath)) {
    throw new Error('Encrypted source file not found');
  }
  const envelope = fs.readFileSync(targetPath);
  if (envelope.length < 4 + 12 + 16 + 32 + 12 + 16) {
    throw new Error('Corrupted encrypted file envelope');
  }
  const magic = envelope.subarray(0, 4).toString('ascii');
  if (magic !== 'VGCM') {
    throw new Error('Unsupported encrypted file format');
  }

  let offset = 4;
  const dekIv = envelope.subarray(offset, offset + 12); offset += 12;
  const dekTag = envelope.subarray(offset, offset + 16); offset += 16;
  const wrappedDek = envelope.subarray(offset, offset + 32); offset += 32;
  const dataIv = envelope.subarray(offset, offset + 12); offset += 12;
  const dataTag = envelope.subarray(offset, offset + 16); offset += 16;
  const ciphertext = envelope.subarray(offset);

  const masterKey = getMasterKey();
  const dekDecipher = crypto.createDecipheriv('aes-256-gcm', masterKey, dekIv);
  dekDecipher.setAuthTag(dekTag);
  const dek = Buffer.concat([dekDecipher.update(wrappedDek), dekDecipher.final()]);

  const dataDecipher = crypto.createDecipheriv('aes-256-gcm', dek, dataIv);
  dataDecipher.setAuthTag(dataTag);
  return Buffer.concat([dataDecipher.update(ciphertext), dataDecipher.final()]);
}

export function clearEncryptedStorage(): void {
  if (fs.existsSync(STORAGE_DIR)) {
    for (const entry of fs.readdirSync(STORAGE_DIR)) {
      const full = path.join(STORAGE_DIR, entry);
      if (full.startsWith(STORAGE_DIR + path.sep)) {
        fs.rmSync(full, { force: true });
      }
    }
  } else {
    ensureDir(STORAGE_DIR);
  }
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}
