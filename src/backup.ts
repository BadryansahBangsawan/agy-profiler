/**
 * Encrypted backup of saved accounts: the vault index entries plus each refresh
 * token, sealed with a passphrase. scrypt (N=2^17, r=8, p=1) derives the key and
 * AES-256-GCM encrypts the whole payload, so emails are hidden too. The header
 * (format, KDF parameters, salt, IV) is authenticated as additional data, so any
 * edit to the file fails to open instead of restoring altered accounts.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { CredentialError } from './args.js';
import type { ProfileMeta } from './vault.js';

export interface BackupPayload {
  createdAt: string;
  profiles: ProfileMeta[];
  /** Credential blob per profile email. */
  secrets: Record<string, string>;
}

interface Header {
  format: 'agyp-backup';
  version: 1;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string };
}

interface BackupFile extends Header {
  cipher: Header['cipher'] & { tag: string };
  data: string;
}

const KDF = { N: 2 ** 17, r: 8, p: 1 };
/** scrypt needs 128 * N * r bytes; Node's default cap is 32 MiB. */
const MAXMEM = 256 * 1024 * 1024;

function deriveKey(passphrase: string, kdf: Header['kdf']): Buffer {
  return scryptSync(passphrase.normalize('NFC'), Buffer.from(kdf.salt, 'base64'), 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: MAXMEM,
  });
}

function aad(header: Header): Buffer {
  const { format, version, kdf, cipher } = header;
  return Buffer.from(JSON.stringify({ format, version, kdf, cipher: { name: cipher.name, iv: cipher.iv } }), 'utf8');
}

export function encryptBackup(payload: BackupPayload, passphrase: string): string {
  const header: Header = {
    format: 'agyp-backup',
    version: 1,
    kdf: { name: 'scrypt', ...KDF, salt: randomBytes(16).toString('base64') },
    cipher: { name: 'aes-256-gcm', iv: randomBytes(12).toString('base64') },
  };
  const cipher = createCipheriv('aes-256-gcm', deriveKey(passphrase, header.kdf), Buffer.from(header.cipher.iv, 'base64'));
  cipher.setAAD(aad(header));
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const file: BackupFile = {
    ...header,
    cipher: { ...header.cipher, tag: cipher.getAuthTag().toString('base64') },
    data: data.toString('base64'),
  };
  return JSON.stringify(file, null, 2) + '\n';
}

const damaged = () => new CredentialError('wrong passphrase or damaged backup; nothing was restored');

export function decryptBackup(text: string, passphrase: string): BackupPayload {
  let file: BackupFile;
  try {
    file = JSON.parse(text) as BackupFile;
  } catch {
    throw damaged();
  }
  const { kdf, cipher } = file ?? {};
  const sane =
    file?.format === 'agyp-backup' &&
    file.version === 1 &&
    kdf?.name === 'scrypt' &&
    // Bound the work a crafted file can ask for.
    [2 ** 14, 2 ** 15, 2 ** 16, 2 ** 17, 2 ** 18].includes(kdf.N) &&
    kdf.r === 8 &&
    kdf.p === 1 &&
    typeof kdf.salt === 'string' &&
    cipher?.name === 'aes-256-gcm' &&
    typeof cipher.iv === 'string' &&
    typeof cipher.tag === 'string' &&
    typeof file.data === 'string';
  if (!sane) throw damaged();

  let plain: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(passphrase, kdf), Buffer.from(cipher.iv, 'base64'));
    decipher.setAAD(aad(file));
    decipher.setAuthTag(Buffer.from(cipher.tag, 'base64'));
    plain = Buffer.concat([decipher.update(Buffer.from(file.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw damaged();
  }
  const payload = JSON.parse(plain) as BackupPayload;
  if (!Array.isArray(payload.profiles) || typeof payload.secrets !== 'object' || payload.secrets === null) throw damaged();
  return payload;
}
