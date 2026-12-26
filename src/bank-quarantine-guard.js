import { statfs } from 'node:fs/promises';

// Conservative operation-specific stop thresholds; no cleanup or DB stop.
export const MIN_FREE_BYTES = 1792n * 1024n * 1024n;
export const MIN_FREE_INODES = 10000n;
export const MAX_WAL_BYTES = 256n * 1024n * 1024n;

export function createQuarantineGuard({ pool, readFs = statfs } = {}) {
  if (!pool) throw new Error('pool required');
  return async () => {
    // Deployment preflight MUST verify PGDATA, WAL and inbox tablespace all
    // reside on this filesystem. Never accept a configurable path at runtime.
    const disk = await readFs('/', { bigint: true });
    const values = [disk?.bavail, disk?.bsize, disk?.ffree];
    if (values.some(v => typeof v !== 'bigint' || v < 0n) || disk.bsize === 0n) throw new Error('DISK_MEASUREMENT_FAILED');
    if (disk.bavail * disk.bsize < MIN_FREE_BYTES || disk.ffree < MIN_FREE_INODES) throw new Error('INSUFFICIENT_SPACE');
    const result = await pool.query('SELECT COALESCE(sum(size),0)::text AS bytes FROM pg_catalog.pg_ls_waldir()');
    const value = result.rows?.[0]?.bytes;
    if (result.rowCount !== 1 || typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('WAL_MEASUREMENT_FAILED');
    if (BigInt(value) > MAX_WAL_BYTES) throw new Error('WAL_LIMIT');
  };
}
