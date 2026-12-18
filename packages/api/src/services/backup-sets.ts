// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// A large backup is several files that are only useful together. Retention
// works on such sets, never on single files, and whatever the age limits say,
// the newest complete backup of each kind is kept: when backups have stopped,
// the last good one is all there is.

const PART_RE = /\.part(\d+)of(\d+)\.vmx$/i;

export interface BackupSet<T> {
  /** The artifact name, without the part suffix. */
  name: string;
  files: T[];
  /** Time of the newest file, ms. */
  at: number;
  complete: boolean;
}

export function setNameOf(fileName: string): string {
  return fileName.replace(PART_RE, '.vmx');
}

/** What restoring this backup brings back, from where it is stored. */
export type BackupContains = 'full' | 'database' | 'company' | 'unknown';
export function containsOf(pathOrKey: string): BackupContains {
  const parts = pathOrKey.split(/[\\/]+/);
  const fileName = parts.at(-1) ?? '';
  if (parts.includes('_system')) return fileName.endsWith('.vmb') ? 'database' : 'full';
  if (parts.some((p) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p))) return 'company';
  return 'unknown';
}

/** The part numbers a multi-part backup lacks. */
export function missingParts(have: Iterable<number>, declared: number): number[] {
  const there = new Set(have);
  return Array.from({ length: Math.max(0, declared) }, (_, i) => i + 1).filter((n) => !there.has(n));
}

/** Group files of one company (or of the system) into sets. */
export function groupIntoSets<T>(files: T[], nameOf: (f: T) => string, timeOf: (f: T) => number): BackupSet<T>[] {
  const sets = new Map<string, BackupSet<T> & { parts: Set<number>; of: number }>();
  for (const f of files) {
    const fileName = nameOf(f);
    const name = setNameOf(fileName);
    const m = PART_RE.exec(fileName);
    const set = sets.get(name) ?? { name, files: [], at: 0, complete: false, parts: new Set<number>(), of: 1 };
    set.files.push(f);
    set.at = Math.max(set.at, timeOf(f));
    set.parts.add(m ? Number(m[1]) : 1);
    set.of = m ? Number(m[2]) : 1;
    set.complete = set.parts.size === set.of;
    sets.set(name, set);
  }
  return [...sets.values()];
}

/** The newest complete set of each kind (.vmx with documents, .vmb database only, .kbk). */
export function newestSets<T>(sets: BackupSet<T>[]): BackupSet<T>[] {
  const newest = new Map<string, BackupSet<T>>();
  for (const s of sets) {
    if (!s.complete) continue;
    const kind = s.name.slice(s.name.lastIndexOf('.'));
    if (s.at >= (newest.get(kind)?.at ?? -1)) newest.set(kind, s);
  }
  return [...newest.values()];
}
