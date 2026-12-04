import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getGuestTtlHours } from '@/lib/auth/config';
import { DeckSpecSchema, type DeckSpec } from '@/lib/schema/slide-spec';

const DECKS_DIR = path.join(process.cwd(), 'data', 'decks');
const GUEST_SWEEP_INTERVAL_MS = 30 * 60 * 1000;
let lastGuestSweepAt = 0;
let guestSweepInFlight = false;

function sanitizeId(id: string): string {
  const clean = id.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) {
    throw new Error('无效的文稿 ID');
  }
  return clean;
}

function sanitizeOwnerId(ownerId: string): string {
  const clean = ownerId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!clean) {
    throw new Error('无效的用户目录标识');
  }
  return clean;
}

function isGuestOwnerId(ownerId?: string): boolean {
  return Boolean(ownerId && ownerId.trim().startsWith('guest_'));
}

export function resolveDecksDir(ownerId?: string): string {
  const trimmed = ownerId?.trim();
  if (trimmed) {
    const safeOwner = sanitizeOwnerId(trimmed);
    if (safeOwner.startsWith('guest_')) {
      return path.join(DECKS_DIR, 'guests', safeOwner);
    }
    return path.join(DECKS_DIR, 'users', safeOwner);
  }
  return DECKS_DIR;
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
 * Sweeps expired `data/decks/guests/guest_*` directories older than `AUTH_GUEST_TTL_HOURS`.
 * Throttled to at most once every 30 minutes unless `force: true`.
 * NEVER touches `data/decks/users/` or flat `data/decks/`.
 */
export async function sweepExpiredGuestDecks(options?: {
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
  const guestsRoot = path.join(DECKS_DIR, 'guests');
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
    // `guests/` directory does not exist yet or is inaccessible — non-fatal
  } finally {
    guestSweepInFlight = false;
  }
  return removed;
}

function triggerGuestSweepIfDue(excludeOwnerId?: string): void {
  if (guestSweepInFlight || Date.now() - lastGuestSweepAt < GUEST_SWEEP_INTERVAL_MS) {
    return;
  }
  void sweepExpiredGuestDecks({ excludeOwnerId }).catch(() => {});
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

async function renameWithWindowsRetry(src: string, dest: string): Promise<void> {
  const maxAttempts = 6;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!retryable || attempt === maxAttempts - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, content, 'utf-8');
    await renameWithWindowsRetry(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export interface DeckSummary {
  id: string;
  title: string;
  subtitle?: string;
  themeId: string;
  slideCount: number;
  updatedAt: string;
  createdAt: string;
}

function toDeckSummary(deck: DeckSpec): DeckSummary {
  return {
    id: deck.id,
    title: deck.title,
    ...(deck.subtitle !== undefined ? { subtitle: deck.subtitle } : {}),
    themeId: deck.themeId,
    slideCount: deck.slides.length,
    createdAt: deck.createdAt,
    updatedAt: deck.updatedAt,
  };
}

function parseDeckSummary(raw: unknown): DeckSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (
    typeof o.id !== 'string' ||
    !o.id ||
    typeof o.title !== 'string' ||
    typeof o.themeId !== 'string' ||
    typeof o.slideCount !== 'number' ||
    !Number.isFinite(o.slideCount) ||
    typeof o.createdAt !== 'string' ||
    typeof o.updatedAt !== 'string'
  ) {
    return null;
  }
  return {
    id: o.id,
    title: o.title,
    ...(typeof o.subtitle === 'string' ? { subtitle: o.subtitle } : {}),
    themeId: o.themeId,
    slideCount: o.slideCount,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

export async function saveDeck(deck: DeckSpec, ownerId?: string): Promise<DeckSpec> {
  const dir = resolveDecksDir(ownerId);
  await ensureDir(dir);
  const safeId = sanitizeId(deck.id);
  const now = new Date().toISOString();
  const normalized: DeckSpec = {
    ...deck,
    id: safeId,
    updatedAt: now,
    createdAt: deck.createdAt || now,
  };
  await writeFileAtomic(
    path.join(dir, `${safeId}.json`),
    JSON.stringify(normalized, null, 2),
  );
  await writeFileAtomic(
    path.join(dir, `${safeId}.meta.json`),
    JSON.stringify(toDeckSummary(normalized)),
  ).catch(() => {
    // Sidecar write failure is non-fatal; listDecks transparently backfills.
  });
  triggerGuestSweepIfDue(ownerId);
  return normalized;
}

export async function getDeck(id: string, ownerId?: string): Promise<DeckSpec | null> {
  try {
    const dir = resolveDecksDir(ownerId);
    const safeId = sanitizeId(id);
    const raw = await fs.readFile(path.join(dir, `${safeId}.json`), 'utf-8');
    const parsed = JSON.parse(raw);
    return DeckSpecSchema.parse(parsed);
  } catch {
    return null;
  }
}

export async function listDecks(ownerId?: string): Promise<DeckSummary[]> {
  triggerGuestSweepIfDue(ownerId);
  try {
    const dir = resolveDecksDir(ownerId);
    if (!isGuestOwnerId(ownerId)) {
      await ensureDir(dir);
    }
    const files = await fs.readdir(dir);
    const summaries: DeckSummary[] = [];

    for (const file of files) {
      if (!file.endsWith('.json') || file.endsWith('.meta.json')) continue;
      const baseId = file.slice(0, -'.json'.length);
      const deckPath = path.join(dir, file);
      const metaPath = path.join(dir, `${baseId}.meta.json`);

      try {
        let summary: DeckSummary | null = null;
        try {
          const [deckStat, metaStat] = await Promise.all([
            fs.stat(deckPath),
            fs.stat(metaPath),
          ]);
          if (metaStat.mtimeMs + 1000 >= deckStat.mtimeMs) {
            const metaRaw = await fs.readFile(metaPath, 'utf-8');
            summary = parseDeckSummary(JSON.parse(metaRaw));
          }
        } catch {
          // Meta sidecar missing or unreadable — backfill below
        }

        if (!summary) {
          const raw = await fs.readFile(deckPath, 'utf-8');
          const deck = DeckSpecSchema.parse(JSON.parse(raw));
          summary = toDeckSummary(deck);
          await writeFileAtomic(metaPath, JSON.stringify(summary)).catch(() => {});
        }

        summaries.push(summary);
      } catch {
        // skip corrupted json
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  } catch {
    return [];
  }
}

export async function deleteDeck(id: string, ownerId?: string): Promise<boolean> {
  try {
    const dir = resolveDecksDir(ownerId);
    const safeId = sanitizeId(id);
    await fs.unlink(path.join(dir, `${safeId}.json`));
    await fs.unlink(path.join(dir, `${safeId}.meta.json`)).catch(() => {});
    return true;
  } catch {
    return false;
  }
}
