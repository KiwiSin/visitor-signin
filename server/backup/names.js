// Backup file names. Pruning only ever deletes files whose names match isBackupName.
const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** Whole site: vsi-backup-2026-11-27-030000.tgz (.enc when protected with a passphrase). */
export const backupName = (encrypted, d = new Date()) => `vsi-backup-${stamp(d)}.tgz${encrypted ? '.enc' : ''}`;
export const isBackupName = (n) => /^vsi-backup-\d{4}-\d{2}-\d{2}-\d{6}\.tgz(\.enc)?$/.test(n);

/** One business: vsi-business-acme-ltd-2026-11-27-030000.tgz */
export const businessBackupName = (slug, encrypted, d = new Date()) => `vsi-business-${slug}-${stamp(d)}.tgz${encrypted ? '.enc' : ''}`;
