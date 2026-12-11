import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface PackageJson {
  name?: string;
  version?: string;
  bin?: Record<string, string> | string;
}

let cachedPackage: PackageJson | undefined;

export function isAgentMonitorPackageManifest(pkg: PackageJson): boolean {
  if (pkg.name === '@davisbuilds/agentmonitor' || pkg.name === 'agentmonitor') return true;
  return typeof pkg.bin === 'object' && pkg.bin !== null && 'amon' in pkg.bin;
}

export function findPackageRoot(startUrl: string = import.meta.url): string {
  let current = path.dirname(fileURLToPath(startUrl));
  while (true) {
    const packageJson = path.join(current, 'package.json');
    if (fs.existsSync(packageJson)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(packageJson, 'utf-8')) as PackageJson;
        if (isAgentMonitorPackageManifest(parsed)) return current;
      } catch {
        // WHY: An unreadable manifest in a nested directory must not hide the enclosing package.
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return process.cwd();
    current = parent;
  }
}

function readPackageJson(): PackageJson {
  if (cachedPackage) return cachedPackage;
  const packagePath = path.join(findPackageRoot(), 'package.json');
  cachedPackage = JSON.parse(fs.readFileSync(packagePath, 'utf-8')) as PackageJson;
  return cachedPackage;
}

export function packageVersion(): string {
  return readPackageJson().version ?? '0.0.0';
}
