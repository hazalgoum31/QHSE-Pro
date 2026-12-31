import fs from 'node:fs';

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

  console.log('DEP_GUARD_OK:', REQUIRED_RUNTIME.join(', '));
}

main();
