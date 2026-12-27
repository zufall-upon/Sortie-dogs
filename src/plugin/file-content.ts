import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";

/** Mutable only so that tests need neither gigabytes nor minutes. */
export const READING = {
  /** Smaller files are read every time: that is quick, and source text is never taken from memory. */
  rememberFrom: 256 * 1024,
  /** A file changed this recently can change again without its timestamps showing it. */
  settledAfter: 2_000,
  /** Reading that took this long is worth telling. */
  notableTime: 10_000,
  notableSize: 4 * 1024 ** 3,
};
const REMEMBERED = 50_000;

interface Content { readonly hash: string; readonly preview: Buffer }
const remembered = new Map<string, { signature: string; hash: Promise<string> }>();

async function identity(path: string) {
  const info = await stat(path, { bigint: true });
  return { signature: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(":"), size: info.size,
    // Without a change time (some file systems have none) a replaced file with a kept date would look the same.
    changed: info.ctimeNs > 0n ? Number((info.mtimeNs > info.ctimeNs ? info.mtimeNs : info.ctimeNs) / 1_000_000n) : Number.POSITIVE_INFINITY };
}

/** Whether the next comparison has to read this file. */
export function isRemembered(path: string, signature: string): boolean { return remembered.get(path)?.signature === signature; }
export const fileIdentity = identity;

/**
 * SHA-256 of a file's complete bytes, with its first `room` bytes. One check compares the same files several times, so a
 * large file is read again only when its identity, size or time of change differs from when it was read.
 */
export async function fileContent(path: string, room = 0): Promise<Content> {
  const found = await identity(path), started = Date.now(), current = reading.getStore();
  let entry = found.size >= BigInt(READING.rememberFrom) ? remembered.get(path) : undefined, preview: Buffer | undefined;
  if (entry?.signature !== found.signature) {
    const read = (async () => {
      const hash = createHash("sha256"), head: Buffer[] = [];
      let kept = 0, received = false;
      try {
        for await (const part of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
          const bytes = part as Buffer;
          received = true; hash.update(bytes);
          if (current) { current.bytes += bytes.length; current.path = path; }
          if (kept < room) { const first = Buffer.from(bytes.subarray(0, room - kept)); head.push(first); kept += first.length; }
        }
      } catch (error) { throw received ? Object.assign(error as Error, { partialRead: true }) : error; }
      preview = Buffer.concat(head);
      return hash.digest("hex");
    })();
    entry = { signature: found.signature, hash: read };
    if (found.size >= BigInt(READING.rememberFrom) && started - found.changed >= READING.settledAfter) {
      const own = entry;
      const forget = () => { if (remembered.get(path) === own) remembered.delete(path); };
      remembered.delete(path); remembered.set(path, own);
      if (remembered.size > REMEMBERED) remembered.delete(remembered.keys().next().value!);
      // Concurrent comparisons share this read. It is kept for later ones only if the file stayed the same throughout.
      void read.then(async () => { if ((await identity(path)).signature !== found.signature) forget(); }).catch(forget);
    }
    if (current) current.files++;
  }
  try {
    const hash = await entry!.hash;
    if (!preview) {
      preview = Buffer.alloc(room);
      if (room) {
        const handle = await open(path, "r");
        try { preview = preview.subarray(0, (await handle.read(preview, 0, room, 0)).bytesRead); } finally { await handle.close(); }
      }
    }
    return { hash, preview };
  } finally { if (current) current.time += Date.now() - started; }
}

/** What comparing files cost one check, and what is being read now. */
export interface FileReading { readonly root: string; readonly session: string; readonly since: number; bytes: number; files: number; time: number; path?: string }
const reading = new AsyncLocalStorage<FileReading>(), active = new Set<FileReading>();

export async function observeReading<T>(state: FileReading, work: () => Promise<T>): Promise<T> {
  active.add(state);
  try { return await reading.run(state, work); } finally { active.delete(state); }
}
export const startReading = (root: string, session: string): FileReading =>
  ({ root, session, since: Date.now(), bytes: 0, files: 0, time: 0 });

export const formatBytes = (bytes: number): string => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;

export function currentReading(root: string, now = Date.now()) {
  return [...active].filter(item => item.root === root && item.bytes > 0 && now - item.since >= READING.notableTime).map(item => ({
    session_id: item.session, seconds: Math.round((now - item.since) / 1000), read: formatBytes(item.bytes), file: item.path?.replaceAll("\\", "/") }));
}
export function readingLabel(root: string): string | undefined {
  const [item] = currentReading(root);
  return item && `🔍 reading files to compare, ${item.read} so far`;
}

/** Beside the result of a check that had to wait for it. */
export function readingNote(readings: readonly FileReading[]): string | undefined {
  const time = readings.reduce((sum, item) => sum + item.time, 0), bytes = readings.reduce((sum, item) => sum + item.bytes, 0);
  return time < READING.notableTime || !bytes ? undefined
    : `SORTIE_FILE_READING: apart from the command itself, this check waited ${Math.round(time / 1000)} s while ${formatBytes(bytes)} in the unit's read/write scope was read to record which files it passed with. ` +
      "Large files are not read again until they change or OpenCode restarts. If the scope holds files this work does not touch, naming only the relevant ones avoids the reading.";
}
