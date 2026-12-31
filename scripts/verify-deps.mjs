import fs from 'node:fs';
import path from 'node:path';

const REQUIRED_RUNTIME = ['firebase-admin', 'express'];
const FORBIDDEN_IN_DEPS = new Set([
  'vitest',
  '@vitest/coverage-v8',
  '@firebase/rules-unit-testing',
  'typescript',
  'tsx',
  'eslint',
  'vite',
  '@vitejs/plugin-react',
]);

function readJson(filePath) {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function main() {
  const pkg = readJson('package.json');
  if (!pkg) {
    console.error('DEP_GUARD_FAILED: package.json not found');
    process.exit(1);
  }

  const lock = readJson('package-lock.json');
  const deps = pkg.dependencies ?? {};
  const devDeps = pkg.devDependencies ?? {};
  const errors = [];

  for (const name of REQUIRED_RUNTIME) {
    if (!deps[name]) {
      errors.push(`Missing in dependencies: ${name}`);
    }
    if (devDeps[name]) {
      errors.push(`Must not remain in devDependencies: ${name}`);
    }
  }

  for (const name of Object.keys(deps)) {
    if (
      FORBIDDEN_IN_DEPS.has(name) ||
      name.startsWith('@types/') ||
      name.startsWith('eslint-')
    ) {
      errors.push(`Forbidden package in dependencies: ${name}`);
    }
  }

  if (lock) {
    const lockDeps = lock.packages?.['']?.dependencies ?? {};
    for (const name of REQUIRED_RUNTIME) {
      if (!lockDeps[name]) {
        errors.push(`Missing in package-lock.json root dependencies: ${name}`);
      }
    }
  }

  if (errors.length > 0) {
    console.error('DEP_GUARD_FAILED:\n- ' + errors.join('\n- '));
    process.exit(1);
  }

  verifyDistExcludesDocs();
  if (process.exitCode && process.exitCode !== 0) {
    process.exit(process.exitCode);
  }

  console.log('DEP_GUARD_OK:', REQUIRED_RUNTIME.join(', '));
}

function verifyDistExcludesDocs() {
  const cwd = process.cwd();
  const forbiddenPaths = [
    path.join(cwd, 'dist', 'docs'),
    path.join(cwd, 'dist', 'runbook-deploy-rollback.md'),
    path.join(cwd, 'dist', 'server', 'docs'),
    path.join(cwd, 'dist-server', 'docs'),
    path.join(cwd, 'dist-server', 'server', 'docs'),
  ];

  for (const target of forbiddenPaths) {
    if (fs.existsSync(target)) {
      console.error(`[verify-deps] Forbidden documentation artifact found: ${target}`);
      process.exitCode = 1;
    }
  }
}

main();
