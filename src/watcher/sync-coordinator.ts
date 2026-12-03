import path from 'node:path';
import type { HarnessId } from '../harnesses/types.js';

function normalizeFilePath(filePath: string): string {
  return path.resolve(filePath);
}

class SyncCoordinator {
  private readonly pendingFiles = new Map<string, Set<HarnessId>>();
  private readonly syncingFiles = new Map<string, number>();
  private readonly activeSweeps = new Map<HarnessId, number>();
  private readonly watchedHarnesses = new Set<HarnessId>();

  markFilePending(harnessId: HarnessId, filePath: string): void {
    const key = normalizeFilePath(filePath);
    let harnesses = this.pendingFiles.get(key);
    if (!harnesses) {
      harnesses = new Set<HarnessId>();
      this.pendingFiles.set(key, harnesses);
    }
    harnesses.add(harnessId);
  }

  clearFilePending(harnessId: HarnessId, filePath: string): void {
    const key = normalizeFilePath(filePath);
    const harnesses = this.pendingFiles.get(key);
    if (!harnesses) return;
    harnesses.delete(harnessId);
    if (harnesses.size === 0) this.pendingFiles.delete(key);
  }

  clearAllPending(): void {
    this.pendingFiles.clear();
  }

  beginFileSync(_harnessId: HarnessId, filePath: string): () => void {
    const key = normalizeFilePath(filePath);
    this.syncingFiles.set(key, (this.syncingFiles.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.syncingFiles.get(key) ?? 1) - 1;
      if (next <= 0) {
        this.syncingFiles.delete(key);
      } else {
        this.syncingFiles.set(key, next);
      }
    };
  }

  withFileSync<T>(harnessId: HarnessId, filePath: string, fn: () => T): T {
    const release = this.beginFileSync(harnessId, filePath);
    try {
      return fn();
    } finally {
      release();
    }
  }

  beginHarnessSweep(harnessId: HarnessId): () => void {
    this.activeSweeps.set(harnessId, (this.activeSweeps.get(harnessId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.activeSweeps.get(harnessId) ?? 1) - 1;
      if (next <= 0) {
        this.activeSweeps.delete(harnessId);
      } else {
        this.activeSweeps.set(harnessId, next);
      }
    };
  }

  setHarnessWatched(harnessId: HarnessId, watched: boolean): void {
    if (watched) {
      this.watchedHarnesses.add(harnessId);
    } else {
      this.watchedHarnesses.delete(harnessId);
    }
  }

  clearWatchedHarnesses(): void {
    this.watchedHarnesses.clear();
  }

  isHarnessWatched(harnessId: HarnessId): boolean {
    return this.watchedHarnesses.has(harnessId);
  }

  isFilePending(filePath: string): boolean {
    return this.pendingFiles.has(normalizeFilePath(filePath));
  }

  isFileSyncing(filePath: string): boolean {
    return this.syncingFiles.has(normalizeFilePath(filePath));
  }

  isFileActive(filePath: string): boolean {
    const key = normalizeFilePath(filePath);
    return this.pendingFiles.has(key) || this.syncingFiles.has(key);
  }

  isHarnessSweepActive(harnessId: HarnessId): boolean {
    return (this.activeSweeps.get(harnessId) ?? 0) > 0;
  }

  isFileBusyForImport(harnessId: HarnessId, filePath: string): boolean {
    return this.isHarnessSweepActive(harnessId) || this.isFileActive(filePath);
  }

  resetForTests(): void {
    this.pendingFiles.clear();
    this.syncingFiles.clear();
    this.activeSweeps.clear();
    this.watchedHarnesses.clear();
  }
}

export const syncCoordinator = new SyncCoordinator();
