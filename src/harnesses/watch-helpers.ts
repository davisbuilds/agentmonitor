import { watch, type FSWatcher } from 'chokidar';
import { shouldExcludePath } from '../util/path-excludes.js';
import type { HarnessWatcherHandle } from './types.js';

export function waitForChokidarReady(target: FSWatcher | undefined, signal: AbortSignal): Promise<void> {
  if (!target || target.readyEmitted || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      target.off('ready', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    target.once('ready', finish);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function createJsonlDirectoryWatcher(options: {
  watchDir: string;
  label: string;
  excludePatterns: string[];
  acceptFile: (filePath: string) => boolean;
  onFileChange: (filePath: string) => void;
}): HarnessWatcherHandle {
  // WHY: Chokidar removed glob support in v4, so watching glob expressions can silently miss every
  // event.
  const fsWatcher = watch(options.watchDir, {
    persistent: true,
    ignoreInitial: true,
    ignored: (filePath, stats) => {
      // WHY: Rejecting directories by file extension would prevent chokidar from reaching their
      // descendants.
      if (!stats?.isFile()) return false;
      return !options.acceptFile(filePath) || shouldExcludePath(options.watchDir, filePath, options.excludePatterns);
    },
    awaitWriteFinish: {
      stabilityThreshold: 300,
      pollInterval: 100,
    },
  });

  const onFsEvent = (filePath: string) => {
    if (!options.acceptFile(filePath)) return;
    if (shouldExcludePath(options.watchDir, filePath, options.excludePatterns)) return;
    options.onFileChange(filePath);
  };
  fsWatcher.on('add', onFsEvent);
  fsWatcher.on('change', onFsEvent);
  fsWatcher.on('error', err => {
    console.error(`[watcher] ${options.label} error:`, err);
  });

  return {
    watchedTargets: () => [options.watchDir],
    waitForReady: signal => waitForChokidarReady(fsWatcher, signal),
    close: () => fsWatcher.close(),
  };
}
