#!/usr/bin/env node
/**
 * TBoat Pure-OSS Repository & Readiness Check
 *
 * Verifies that this public open-source `TBoat` repository is completely
 * self-contained and free of any private cloud wrapper artifacts:
 *   1. Private `cloud/` directory does NOT exist inside this OSS repository
 *   2. Zero reverse references from `apps/` or `packages/` into private cloud code
 *   3. Root `package.json` does not include `cloud` in workspaces
 *   4. Option A license files and SPDX `"license"` fields are complete and valid
 *   5. Self-hosted Docker & Compose artifacts exist and stay OSS-clean
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const OSS_ROOTS = ['apps', 'packages'];
const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.vite',
  '.turbo',
  'coverage',
  '.git',
]);
const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
]);

const FORBIDDEN_PATTERNS = [
  { name: 'import_or_reference_to_tboat_cloud', regex: /@tboat\/cloud\b/ },
  {
    name: 'relative_import_into_cloud_dir',
    regex: /(?:from\s+['"]|import\s*\(\s*['"]|require\s*\(\s*['"])(?:\.\.\/)+cloud(?:\/|['"])/,
  },
  { name: 'cloud_route_prefix_literal', regex: /['"`]\/cloud(?:\/[^'"`]*)?['"`]/ },
  { name: 'cloud_only_table_cloud_tenant_plans', regex: /\bcloud_tenant_plans\b/ },
  { name: 'cloud_only_table_cloud_tenant_domains', regex: /\bcloud_tenant_domains\b/ },
  { name: 'cloud_only_table_cloud_email_verifications', regex: /\bcloud_email_verifications\b/ },
  { name: 'cloud_only_operator_secret_env', regex: /\bCLOUD_OPERATOR_(?:SECRET|API_KEY)\b/ },
  {
    name: 'cloud_workspace_entry_in_package_json',
    regex: /["']cloud(?:\/\*?)?["']/,
    onlyFilesMatching: /package\.json$/,
  },
];

const EXPECTED_PACKAGE_LICENSES = [
  { dir: 'packages/protocol', spdx: 'Apache-2.0', marker: 'Apache License' },
  { dir: 'packages/design-system', spdx: 'Apache-2.0', marker: 'Apache License' },
  { dir: 'apps/connector', spdx: 'Apache-2.0', marker: 'Apache License' },
  { dir: 'apps/server', spdx: 'AGPL-3.0-only', marker: 'GNU AFFERO GENERAL PUBLIC LICENSE' },
  { dir: 'apps/admin', spdx: 'AGPL-3.0-only', marker: 'GNU AFFERO GENERAL PUBLIC LICENSE' },
  { dir: 'apps/desktop', spdx: 'AGPL-3.0-only', marker: 'GNU AFFERO GENERAL PUBLIC LICENSE' },
];

const errors = [];

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (SCANNED_EXTENSIONS.has(ext)) {
        out.push(fullPath);
      }
    }
  }
  return out;
}

// 0. Ensure private `cloud/` directory is NOT present inside the pure-OSS repo
if (fs.existsSync(path.join(repoRoot, 'cloud'))) {
  errors.push(
    'private cloud/ directory must not exist inside the pure-OSS TBoat repository (keep it in the separate sibling tboat-cloud repo)',
  );
}

// 1. Open-Core boundary scan across apps/ & packages/
let scannedCount = 0;
for (const root of OSS_ROOTS) {
  for (const filePath of walkFiles(path.join(repoRoot, root))) {
    scannedCount += 1;
    const relPath = path.relative(repoRoot, filePath);
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.onlyFilesMatching && !rule.onlyFilesMatching.test(relPath)) {
        continue;
      }
      for (let i = 0; i < lines.length; i += 1) {
        if (rule.regex.test(lines[i])) {
          errors.push(`boundary: ${relPath}:${i + 1} [${rule.name}] ${lines[i].trim().slice(0, 120)}`);
        }
      }
    }
  }
}

// 2. Root package.json workspaces & scripts check
const rootPkgPath = path.join(repoRoot, 'package.json');
if (!fs.existsSync(rootPkgPath)) {
  errors.push('missing root package.json');
} else {
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'));
  const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  for (const ws of workspaces) {
    if (typeof ws === 'string' && /(^|\/)cloud(\/|$)/.test(ws)) {
      errors.push(`root package.json workspaces must not include "${ws}"`);
    }
  }
}

// 3. Option A license files & package.json SPDX declarations
const requiredRootLicenses = [
  { file: 'LICENSE', marker: 'AGPL-3.0-only' },
  { file: 'LICENSE-APACHE', marker: 'Version 2.0, January 2004' },
  { file: 'LICENSE-AGPL-3.0', marker: 'GNU AFFERO GENERAL PUBLIC LICENSE' },
];
for (const { file, marker } of requiredRootLicenses) {
  const full = path.join(repoRoot, file);
  if (!fs.existsSync(full)) {
    errors.push(`missing root ${file}`);
  } else {
    const content = fs.readFileSync(full, 'utf8');
    if (!content.includes(marker)) {
      errors.push(`root ${file} is missing expected text "${marker}"`);
    }
  }
}

for (const pkg of EXPECTED_PACKAGE_LICENSES) {
  const pkgJsonPath = path.join(repoRoot, pkg.dir, 'package.json');
  const licensePath = path.join(repoRoot, pkg.dir, 'LICENSE');

  if (!fs.existsSync(pkgJsonPath)) {
    errors.push(`missing ${pkg.dir}/package.json`);
  } else {
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
    if (parsed.license !== pkg.spdx) {
      errors.push(`${pkg.dir}/package.json license="${parsed.license ?? ''}", expected "${pkg.spdx}"`);
    }
  }

  if (!fs.existsSync(licensePath)) {
    errors.push(`missing ${pkg.dir}/LICENSE`);
  } else {
    const text = fs.readFileSync(licensePath, 'utf8');
    if (!text.includes(pkg.marker)) {
      errors.push(`${pkg.dir}/LICENSE is missing expected text "${pkg.marker}"`);
    }
  }
}

// 4. Self-hosted deployment artifacts sanity check
for (const file of ['Dockerfile', '.dockerignore', 'compose.yml', 'compose.selfhosted.yml', '.env.selfhosted.example']) {
  if (!fs.existsSync(path.join(repoRoot, file))) {
    errors.push(`missing self-hosted deployment file: ${file}`);
  }
}

const dockerfilePath = path.join(repoRoot, 'Dockerfile');
if (fs.existsSync(dockerfilePath)) {
  const dockerfile = fs.readFileSync(dockerfilePath, 'utf8');
  if (/\bcloud\//.test(dockerfile)) {
    errors.push('root Dockerfile must not reference cloud/');
  }
  if (!dockerfile.includes('TBOAT_DEPLOYMENT_MODE=single_company')) {
    errors.push('root Dockerfile must default TBOAT_DEPLOYMENT_MODE=single_company');
  }
  if (!dockerfile.includes('ADMIN_DIST_DIR=/app/apps/admin/dist')) {
    errors.push('root Dockerfile must set ADMIN_DIST_DIR=/app/apps/admin/dist');
  }
  if (!dockerfile.includes('/api/v1/health')) {
    errors.push('root Dockerfile must define a /api/v1/health HEALTHCHECK');
  }
  if (!/^\s*USER\s+node\b/m.test(dockerfile)) {
    errors.push('root Dockerfile must run as non-root USER node');
  }
}

const composeDevPath = path.join(repoRoot, 'compose.yml');
if (fs.existsSync(composeDevPath)) {
  const composeDev = fs.readFileSync(composeDevPath, 'utf8');
  if (!/^\s+postgres:/m.test(composeDev) || !/^\s+redis:/m.test(composeDev)) {
    errors.push('compose.yml must preserve postgres and redis services for `npm run db:up`');
  }
}

const envSelfhostedPath = path.join(repoRoot, '.env.selfhosted.example');
if (fs.existsSync(envSelfhostedPath)) {
  const envExample = fs.readFileSync(envSelfhostedPath, 'utf8');
  if (envExample.includes('tboat-dev-cookie-secret-change-me')) {
    errors.push('.env.selfhosted.example must not reuse the dev COOKIE_SECRET default');
  }
}

if (errors.length > 0) {
  console.error(`[export-oss-check] FAIL (${errors.length} issue(s)):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `[export-oss-check] PASS: Confirmed cloud/ absent, scanned ${scannedCount} OSS files (0 boundary violations), verified Option A licenses (6 packages + 3 root files), and validated self-hosted Docker/Compose config.`,
);
