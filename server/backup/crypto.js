// Optional passphrase protection for backup files.
// Format: "VSIBK1\n" | salt(16) | frames..., each frame = len(4, BE) | ciphertext | tag(16).
// Every frame is AES-256-GCM with a counter nonce; the last frame is flagged in the AAD, so a file
// that was cut short, changed, or opened with the wrong passphrase is always detected.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Transform } from 'node:stream';

const MAGIC = Buffer.from('VSIBK1\n');
const CHUNK = 1024 * 1024;
const keyFor = (pass, salt) => crypto.scryptSync(pass, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
const nonce = (n) => { const b = Buffer.alloc(12); b.writeBigUInt64BE(BigInt(n), 4); return b; };

export function isEncryptedFile(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(MAGIC.length);
    fs.readSync(fd, b, 0, b.length, 0);
    return b.equals(MAGIC);
  } finally { fs.closeSync(fd); }
}

export function encryptStream(pass) {
  const salt = crypto.randomBytes(16);
  const key = keyFor(pass, salt);
  let buf = Buffer.alloc(0);
  let n = 0;
  let started = false;
  const seal = (plain, last) => {
    const c = crypto.createCipheriv('aes-256-gcm', key, nonce(n++));
    c.setAAD(Buffer.from([last ? 1 : 0]));
    const ct = Buffer.concat([c.update(plain), c.final()]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(ct.length);
    return Buffer.concat([len, ct, c.getAuthTag()]);
  };
  return new Transform({
    transform(chunk, _enc, cb) {
      if (!started) { this.push(Buffer.concat([MAGIC, salt])); started = true; }
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > CHUNK) { this.push(seal(buf.subarray(0, CHUNK), false)); buf = buf.subarray(CHUNK); }
      cb();
    },
    flush(cb) {
      if (!started) this.push(Buffer.concat([MAGIC, salt]));
      this.push(seal(buf, true));
      cb();
    },
  });
}

export function decryptStream(pass) {
  let buf = Buffer.alloc(0);
  let n = 0;
  let key = null;
  let sawLast = false;
  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        buf = Buffer.concat([buf, chunk]);
        if (!key) {
          if (buf.length < MAGIC.length + 16) return cb();
          if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not encrypted');
          key = keyFor(pass, buf.subarray(MAGIC.length, MAGIC.length + 16));
          buf = buf.subarray(MAGIC.length + 16);
        }
        while (buf.length >= 4) {
          if (sawLast) throw new Error('data after the end');
          const len = buf.readUInt32BE(0);
          if (len > CHUNK + 16) throw new Error('corrupt');
          if (buf.length < 4 + len + 16) break;
          const ct = buf.subarray(4, 4 + len);
          const tag = buf.subarray(4 + len, 4 + len + 16);
          let plain = null;
          for (const last of [false, true]) {
            try {
              const d = crypto.createDecipheriv('aes-256-gcm', key, nonce(n));
              d.setAAD(Buffer.from([last ? 1 : 0]));
              d.setAuthTag(tag);
              plain = Buffer.concat([d.update(ct), d.final()]);
              if (last) sawLast = true;
              break;
            } catch { /* try the other flag */ }
          }
          if (!plain) throw new Error('wrong passphrase or damaged file');
          n++;
          buf = buf.subarray(4 + len + 16);
          this.push(plain);
        }
        return cb();
      } catch (e) { return cb(e); }
    },
    flush(cb) { cb(sawLast && buf.length === 0 ? null : new Error('The backup file is incomplete.')); },
  });
}
