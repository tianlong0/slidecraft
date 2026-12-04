import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getGuestTtlHours } from '@/lib/auth/config';

const TEMPLATES_DIR = path.join(process.cwd(), 'data', 'templates');
const GUEST_SWEEP_INTERVAL_MS = 30 * 60 * 1000;
let lastGuestSweepAt = 0;
let guestSweepInFlight = false;

function sanitizeTemplateId(id: string): string {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function sanitizeOwnerId(ownerId: string): string {
  const clean = ownerId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) {
    throw new Error('无效的用户目录标识');
  }
  return clean;
}

export function resolveTemplatesDir(ownerId?: string): string {
  const trimmed = ownerId?.trim();
  if (trimmed) {
    const safeOwner = sanitizeOwnerId(trimmed);
    if (safeOwner.startsWith('guest_')) {
      return path.join(TEMPLATES_DIR, 'guests', safeOwner);
    }
    return path.join(TEMPLATES_DIR, 'users', safeOwner);
  }
  return TEMPLATES_DIR;
}

async function getLatestDirMtimeMs(dirPath: string): Promise<number> {
  const dirStat = await fs.stat(dirPath);
  let latest = dirStat.mtimeMs;
  try {
    const children = await fs.readdir(dirPath);
    for (const child of children) {
      try {
        const st = await fs.stat(path.join(dirPath, child));
        if (st.mtimeMs > latest) latest = st.mtimeMs;
      } catch {
        // ignore transient file removals
      }
    }
  } catch {
    // ignore unreadable dir
  }
  return latest;
}

/**
 * Sweeps expired `data/templates/guests/guest_*` directories older than `AUTH_GUEST_TTL_HOURS`.
 * Throttled to at most once every 30 minutes unless `force: true`.
 * NEVER touches `data/templates/users/` or flat `data/templates/`.
 */
export async function sweepExpiredGuestTemplates(options?: {
  force?: boolean;
  ttlHours?: number;
  excludeOwnerId?: string;
}): Promise<number> {
  const now = Date.now();
  if (!options?.force && (guestSweepInFlight || now - lastGuestSweepAt < GUEST_SWEEP_INTERVAL_MS)) {
    return 0;
  }
  guestSweepInFlight = true;
  lastGuestSweepAt = now;
  const guestsRoot = path.join(TEMPLATES_DIR, 'guests');
  const ttlMs = Math.max(1, options?.ttlHours ?? getGuestTtlHours()) * 3600 * 1000;
  const exclude = options?.excludeOwnerId ? sanitizeOwnerId(options.excludeOwnerId) : null;
  let removed = 0;

  try {
    const entries = await fs.readdir(guestsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!entry.name.startsWith('guest_')) continue;
      if (exclude && entry.name === exclude) continue;
      const fullPath = path.join(guestsRoot, entry.name);
      if (path.dirname(fullPath) !== guestsRoot) continue;
      try {
        const latestMtime = await getLatestDirMtimeMs(fullPath);
        if (now - latestMtime > ttlMs) {
          await fs.rm(fullPath, { recursive: true, force: true });
          removed++;
        }
      } catch {
        // ignore individual directory errors
      }
    }
  } catch {
    // `guests/` directory does not exist yet — non-fatal
  } finally {
    guestSweepInFlight = false;
  }
  return removed;
}

function triggerGuestSweepIfDue(excludeOwnerId?: string): void {
  if (guestSweepInFlight || Date.now() - lastGuestSweepAt < GUEST_SWEEP_INTERVAL_MS) {
    return;
  }
  void sweepExpiredGuestTemplates({ excludeOwnerId }).catch(() => {});
}

export async function saveTemplateFile(buf: Buffer, ownerId?: string): Promise<string> {
  const dir = resolveTemplatesDir(ownerId);
  await fs.mkdir(dir, { recursive: true });
  const templateId = `tmpl_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
  const targetPath = path.join(dir, `${templateId}.pptx`);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmpPath, buf);
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  triggerGuestSweepIfDue(ownerId);
  return templateId;
}

export async function readTemplateFile(
  templateId: string,
  ownerId?: string,
): Promise<Buffer | null> {
  const cleanId = sanitizeTemplateId(templateId);
  if (!cleanId) return null;
  const dir = resolveTemplatesDir(ownerId);
  try {
    return await fs.readFile(path.join(dir, `${cleanId}.pptx`));
  } catch {
    return null;
  }
}
