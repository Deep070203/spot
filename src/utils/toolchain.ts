import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  normalizeCommandWithVenv,
  resolveRepoEnv,
  type ResolvedRepoEnv,
} from './env.js';
import { isHuntSource } from './hunt-scope.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export type ProjectLanguage =
  | 'python'
  | 'typescript'
  | 'javascript'
  | 'go'
  | 'rust'
  | 'unknown';

export type PackageManager =
  | 'npm'
  | 'pnpm'
  | 'yarn'
  | 'bun'
  | 'uv'
  | 'poetry'
  | 'pip'
  | 'go'
  | 'cargo'
  | 'unknown';

export interface DetectedProject {
  repoDir: string;
  primaryLanguage: ProjectLanguage;
  languages: ProjectLanguage[];
  packageManager: PackageManager;
  manifests: string[];
  isEsm: boolean;
  hasTypeScript: boolean;
  testRunner: string;
  testCommand?: string;
  buildCommand?: string;
  typecheckCommand?: string;
}

export interface SourceHeuristics {
  language: ProjectLanguage;
  isEsm: boolean;
  requiresJsExtensionsInImports: boolean;
  hasPytest: boolean;
  hasVitest: boolean;
  hasJest: boolean;
  hasNodeTest: boolean;
  hasCargoWorkspace: boolean;
  goModulePath?: string;
  frameworks: string[];
  notes: string[];
}

export interface PreparedWorkspace {
  project: DetectedProject;
  env: ResolvedRepoEnv;
  heuristics: SourceHeuristics;
  ready: boolean;
  notes: string[];
}

export interface RustPackageInfo {
  packageName: string;
  manifestPath: string;
  crateDir: string;
  isWorkspace: boolean;
  testFilePath: string;
}

export interface ResolveProbeOptions {
  probeName?: string;
  targetFile?: string;
  language?: ProjectLanguage;
}

export interface BuildProbeCommandOptions {
  testName?: string;
  rustPackageName?: string;
  useModuleRun?: boolean;
}

export interface ProbeCommandSpec {
  command: string;
  cwd: string;
  language: ProjectLanguage;
  probeFilePath: string;
  timeoutMs: number;
}

export interface AssessProbeFailureInput {
  language: ProjectLanguage;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  probeFilePath?: string;
  probeContent?: string;
  targetFile?: string;
  targetSymbol?: string;
  expectedErrorPattern?: RegExp | string;
}

export interface ProbeFailureAssessment {
  valid: boolean;
  category:
    | 'genuine_failure'
    | 'passed_unexpectedly'
    | 'mock_standin'
    | 'environmental_failure'
    | 'remote_auth_failure'
    | 'probe_syntax_or_compile_error'
    | 'insufficient_evidence';
  reason: string;
  environmental: boolean;
  mockStandin: boolean;
}

export interface CallerReference {
  file: string;
  line: number;
  snippet: string;
  isEntrypoint: boolean;
}

export interface ReachabilityAssessment {
  reachable: boolean;
  targetFile: string;
  targetSymbol: string;
  definedInTarget: boolean;
  isExported: boolean;
  isEntrypoint: boolean;
  callers: CallerReference[];
  reason: string;
}

export interface AssessReachabilityOptions {
  files?: Record<string, string>;
  candidateFiles?: string[];
  maxFiles?: number;
  probeContent?: string;
}

const EXTENSIONS_BY_LANGUAGE: Record<ProjectLanguage, string[]> = {
  python: ['.py'],
  typescript: ['.ts', '.tsx', '.mts', '.cts'],
  javascript: ['.js', '.jsx', '.mjs', '.cjs'],
  go: ['.go'],
  rust: ['.rs'],
  unknown: ['.ts', '.js', '.py', '.go', '.rs'],
};

const ENVIRONMENTAL_PATTERNS: Array<{ pattern: RegExp; isAuth: boolean; label: string }> = [
  {
    pattern: /\b(?:HTTP\s*)?(?:401|403)\b.*(?:Unauthorized|Forbidden|Bad credentials|rate limit|authentication)/i,
    isAuth: true,
    label: 'Remote HTTP 401/403 authentication or authorization error',
  },
  {
    pattern: /\b(?:status(?:Code)?[:= ]+(?:401|403)|Request failed with status code (?:401|403)|Unauthorized|Forbidden)\b/i,
    isAuth: true,
    label: 'Remote 401/403 access failure',
  },
  {
    pattern: /\b(?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNRESET|socket hang up|network timeout|Failed to fetch|ConnectionRefusedError)\b/i,
    isAuth: false,
    label: 'Network or remote service unavailability',
  },
  {
    pattern: /\b(?:No module named|ModuleNotFoundError|Cannot find module|ERR_MODULE_NOT_FOUND|command not found|ENOENT: no such file)\b/i,
    isAuth: false,
    label: 'Missing dependency, binary, or workspace module',
  },
  {
    pattern: /\b(?:Missing (?:API|auth|access)[ _-]?(?:key|token)|GITHUB_TOKEN|OPENAI_API_KEY|META_API_KEY).*(?:not set|missing|required|invalid)\b/i,
    isAuth: true,
    label: 'Missing environment credential',
  },
];

const PROBE_COMPILE_PATTERNS: RegExp[] = [
  /\bSyntaxError:/,
  /\bIndentationError:/,
  /\berror TS\d+:/,
  /\bcannot find package\b/i,
  /\berror\[E\d+\]:/,
];

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readTextIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

function sanitizeProbeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'spot_probe';
}

export function huntExtensions(
  projectOrLanguage: DetectedProject | ProjectLanguage,
): string[] {
  if (typeof projectOrLanguage === 'string') {
    return [...EXTENSIONS_BY_LANGUAGE[projectOrLanguage]];
  }
  const exts = new Set<string>();
  for (const lang of projectOrLanguage.languages) {
    for (const ext of EXTENSIONS_BY_LANGUAGE[lang] ?? []) {
      exts.add(ext);
    }
  }
  if (exts.size === 0) {
    return [...EXTENSIONS_BY_LANGUAGE.unknown];
  }
  return [...exts];
}

export function commandTimeoutMs(
  kind: 'probe' | 'test' | 'build' | 'install',
  language: ProjectLanguage = 'unknown',
): number {
  const baseByKind: Record<typeof kind, number> = {
    probe: 30_000,
    test: 120_000,
    build: 180_000,
    install: 240_000,
  };
  let timeout = baseByKind[kind];
  if (language === 'rust') {
    timeout = Math.round(timeout * 2);
  } else if (language === 'go' && (kind === 'build' || kind === 'test')) {
    timeout = Math.round(timeout * 1.5);
  }
  return timeout;
}

async function collectLanguageCounts(repoDir: string): Promise<Record<ProjectLanguage, number>> {
  const counts: Record<ProjectLanguage, number> = {
    python: 0,
    typescript: 0,
    javascript: 0,
    go: 0,
    rust: 0,
    unknown: 0,
  };

  let files: string[] = [];
  if (await fileExists(path.join(repoDir, '.git'))) {
    try {
      const { stdout } = await execFileAsync('git', ['ls-files', '-z'], {
        cwd: repoDir,
        maxBuffer: 64 * 1024 * 1024,
      });
      files = stdout.split('\0').filter(Boolean);
    } catch {
      files = [];
    }
  }

  if (files.length === 0) {
    const skip = new Set(['.git', 'node_modules', 'vendor', 'dist', 'target', 'build', '.venv', 'venv']);
    async function walk(dir: string, rel: string, depth: number): Promise<void> {
      if (depth > 5) return;
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (skip.has(entry.name) || entry.name.startsWith('.')) continue;
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(path.join(dir, entry.name), childRel, depth + 1);
        } else {
          files.push(childRel);
        }
      }
    }
    await walk(repoDir, '', 0);
  }

  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    if (
      norm.includes('/node_modules/') ||
      norm.startsWith('node_modules/') ||
      norm.includes('/vendor/') ||
      norm.startsWith('vendor/') ||
      norm.includes('/dist/') ||
      norm.startsWith('dist/') ||
      norm.includes('/target/') ||
      norm.startsWith('target/') ||
      norm.endsWith('.d.ts')
    ) {
      continue;
    }
    const ext = path.posix.extname(norm).toLowerCase();
    if (ext === '.py') counts.python += 1;
    else if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') counts.typescript += 1;
    else if (ext === '.go') counts.go += 1;
    else if (ext === '.rs') counts.rust += 1;
    else if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') counts.javascript += 1;
  }

  return counts;
}

export async function detectProject(repoDir: string): Promise<DetectedProject> {
  const resolved = path.resolve(repoDir);
  const manifests: string[] = [];
  const languages: ProjectLanguage[] = [];

  const [
    pkgJsonRaw,
    hasTsConfig,
    pyprojectRaw,
    hasSetupPy,
    hasRequirements,
    goModRaw,
    cargoTomlRaw,
    sourceCounts,
  ] = await Promise.all([
    readTextIfExists(path.join(resolved, 'package.json')),
    fileExists(path.join(resolved, 'tsconfig.json')),
    readTextIfExists(path.join(resolved, 'pyproject.toml')),
    fileExists(path.join(resolved, 'setup.py')),
    fileExists(path.join(resolved, 'requirements.txt')),
    readTextIfExists(path.join(resolved, 'go.mod')),
    readTextIfExists(path.join(resolved, 'Cargo.toml')),
    collectLanguageCounts(resolved),
  ]);

  let isEsm = false;
  let hasTypeScript = hasTsConfig || sourceCounts.typescript > 0;
  let packageManager: PackageManager = 'unknown';
  let testRunner = 'unknown';
  let testCommand: string | undefined;
  let buildCommand: string | undefined;
  let typecheckCommand: string | undefined;

  const coreCandidates: Array<{ lang: ProjectLanguage; count: number }> = [
    { lang: 'python', count: sourceCounts.python },
    { lang: 'typescript', count: sourceCounts.typescript },
    { lang: 'go', count: sourceCounts.go },
    { lang: 'rust', count: sourceCounts.rust },
  ];
  const coreRanked = coreCandidates.filter((x) => x.count > 0);
  coreRanked.sort((a, b) => b.count - a.count);

  const dominantSourceLang: ProjectLanguage | undefined =
    coreRanked[0]?.lang ?? (sourceCounts.javascript > 0 ? 'javascript' : undefined);

  if (pkgJsonRaw !== null) {
    manifests.push('package.json');
    try {
      const pkg = JSON.parse(pkgJsonRaw) as {
        type?: string;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      isEsm = pkg.type === 'module';
      const allDeps = {
        ...(pkg.dependencies ?? {}),
        ...(pkg.devDependencies ?? {}),
      };
      if (allDeps.typescript || hasTsConfig) {
        hasTypeScript = true;
      }
      if (!dominantSourceLang || dominantSourceLang === 'typescript' || dominantSourceLang === 'javascript') {
        if (await fileExists(path.join(resolved, 'pnpm-lock.yaml'))) {
          packageManager = 'pnpm';
        } else if (await fileExists(path.join(resolved, 'yarn.lock'))) {
          packageManager = 'yarn';
        } else if (await fileExists(path.join(resolved, 'bun.lockb'))) {
          packageManager = 'bun';
        } else {
          packageManager = 'npm';
        }

        if (hasTypeScript) {
          languages.push('typescript');
        } else {
          languages.push('javascript');
        }

        const scripts = pkg.scripts ?? {};
        if (scripts.test) testCommand = `${packageManager} test`;
        if (scripts.build) buildCommand = `${packageManager} run build`;
        if (scripts.typecheck) {
          typecheckCommand = `${packageManager} run typecheck`;
        } else if (hasTypeScript) {
          typecheckCommand = 'npx tsc --noEmit';
        }

        if (allDeps.vitest || scripts.test?.includes('vitest')) {
          testRunner = 'vitest';
        } else if (allDeps.jest || scripts.test?.includes('jest')) {
          testRunner = 'jest';
        } else if (allDeps.tsx || scripts.test?.includes('tsx')) {
          testRunner = 'tsx';
        } else {
          testRunner = 'node:test';
        }
      }
    } catch {
      if (!dominantSourceLang) {
        languages.push(hasTsConfig ? 'typescript' : 'javascript');
      }
    }
  } else if (hasTsConfig) {
    manifests.push('tsconfig.json');
    languages.push('typescript');
    hasTypeScript = true;
    packageManager = 'npm';
    testRunner = 'node:test';
    typecheckCommand = 'npx tsc --noEmit';
  }

  if (pyprojectRaw !== null || hasSetupPy || hasRequirements || sourceCounts.python > 0) {
    if (pyprojectRaw !== null) manifests.push('pyproject.toml');
    if (hasSetupPy) manifests.push('setup.py');
    if (hasRequirements) manifests.push('requirements.txt');
    if (!languages.includes('python')) languages.push('python');

    if (packageManager === 'unknown' || dominantSourceLang === 'python') {
      if (await fileExists(path.join(resolved, 'uv.lock'))) {
        packageManager = 'uv';
      } else if (await fileExists(path.join(resolved, 'poetry.lock'))) {
        packageManager = 'poetry';
      } else {
        packageManager = 'pip';
      }
    }

    if (testRunner === 'unknown' || dominantSourceLang === 'python') {
      const usesPytest =
        pyprojectRaw?.includes('pytest') ||
        (await fileExists(path.join(resolved, 'pytest.ini'))) ||
        (await fileExists(path.join(resolved, 'conftest.py')));
      testRunner = usesPytest ? 'pytest' : 'unittest';
      testCommand = usesPytest ? 'pytest' : 'python -m unittest';
    }
  }

  if (goModRaw !== null || sourceCounts.go > 0) {
    if (goModRaw !== null) manifests.push('go.mod');
    if (!languages.includes('go')) languages.push('go');
    if (packageManager === 'unknown' || dominantSourceLang === 'go') packageManager = 'go';
    if (testRunner === 'unknown' || dominantSourceLang === 'go') {
      testRunner = 'go test';
      testCommand = 'go test ./...';
      buildCommand = 'go build ./...';
    }
  }

  if (cargoTomlRaw !== null || sourceCounts.rust > 0) {
    if (cargoTomlRaw !== null) manifests.push('Cargo.toml');
    if (!languages.includes('rust')) languages.push('rust');
    if (packageManager === 'unknown' || dominantSourceLang === 'rust') packageManager = 'cargo';
    if (testRunner === 'unknown' || dominantSourceLang === 'rust') {
      testRunner = 'cargo test';
      testCommand = 'cargo test';
      buildCommand = 'cargo build';
    }
  }

  if (dominantSourceLang && !languages.includes(dominantSourceLang)) {
    languages.unshift(dominantSourceLang);
  }
  const primaryLanguage = dominantSourceLang ?? languages[0] ?? 'unknown';
  if (primaryLanguage !== 'unknown') {
    const rest = languages.filter((l) => l !== primaryLanguage);
    languages.splice(0, languages.length, primaryLanguage, ...rest);
  }

  return {
    repoDir: resolved,
    primaryLanguage,
    languages,
    packageManager,
    manifests,
    isEsm,
    hasTypeScript,
    testRunner,
    testCommand,
    buildCommand,
    typecheckCommand,
  };
}

export async function typescriptProbeFile(
  repoDir: string,
  probeName = 'spot_probe',
): Promise<string> {
  const resolved = path.resolve(repoDir);
  const slug = sanitizeProbeSlug(probeName);
  const pkgRaw = await readTextIfExists(path.join(resolved, 'package.json'));
  let isEsm = true;
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { type?: string };
      isEsm = pkg.type === 'module';
    } catch {
      isEsm = true;
    }
  }

  const ext = isEsm ? '.mts' : '.ts';
  const testsDir = path.join(resolved, 'tests');
  const testDir = path.join(resolved, 'test');

  if (await fileExists(testsDir)) {
    return path.join(testsDir, `${slug}.probe${ext}`);
  }
  if (await fileExists(testDir)) {
    return path.join(testDir, `${slug}.probe${ext}`);
  }
  return path.join(resolved, `${slug}.probe${ext}`);
}

export async function goProbeFile(
  repoDir: string,
  targetFile?: string,
  probeName = 'spot_probe',
): Promise<{ filePath: string; packageName: string }> {
  const resolved = path.resolve(repoDir);
  const slug = sanitizeProbeSlug(probeName);
  const targetDir = targetFile
    ? path.dirname(path.resolve(resolved, targetFile))
    : resolved;

  let packageName = path.basename(targetDir) || 'main';
  try {
    const entries = await fs.readdir(targetDir);
    for (const entry of entries) {
      if (!entry.endsWith('.go')) continue;
      const content = await readTextIfExists(path.join(targetDir, entry));
      const pkgMatch = content?.match(/^\s*package\s+([A-Za-z_]\w*)/m);
      if (pkgMatch?.[1]) {
        packageName = pkgMatch[1].replace(/_test$/, '');
        break;
      }
    }
  } catch {
    // Directory might not exist yet; keep inferred package name.
  }

  return {
    filePath: path.join(targetDir, `${slug}_test.go`),
    packageName,
  };
}

export async function rustPackage(
  repoDir: string,
  targetFile?: string,
  probeName = 'spot_probe',
): Promise<RustPackageInfo> {
  const resolved = path.resolve(repoDir);
  const slug = sanitizeProbeSlug(probeName);
  const rootCargoPath = path.join(resolved, 'Cargo.toml');
  const rootCargo = (await readTextIfExists(rootCargoPath)) ?? '';
  const isWorkspace = /\[workspace\]/.test(rootCargo);

  let selectedManifest = rootCargoPath;
  let selectedDir = resolved;

  if (targetFile) {
    let cursor = path.dirname(path.resolve(resolved, targetFile));
    while (cursor.startsWith(resolved)) {
      const candidate = path.join(cursor, 'Cargo.toml');
      const content = await readTextIfExists(candidate);
      if (content && /\[package\]/.test(content)) {
        selectedManifest = candidate;
        selectedDir = cursor;
        break;
      }
      if (cursor === resolved) break;
      cursor = path.dirname(cursor);
    }
  }

  const manifestText =
    selectedManifest === rootCargoPath
      ? rootCargo
      : (await readTextIfExists(selectedManifest)) ?? rootCargo;
  const nameMatch = manifestText.match(
    /\[package\][\s\S]*?\bname\s*=\s*["']([^"']+)["']/,
  );
  const packageName = nameMatch?.[1] ?? path.basename(selectedDir);

  return {
    packageName,
    manifestPath: selectedManifest,
    crateDir: selectedDir,
    isWorkspace,
    testFilePath: path.join(selectedDir, 'tests', `${slug}.rs`),
  };
}

export async function detectSourceHeuristics(
  repoDir: string,
  project?: DetectedProject,
): Promise<SourceHeuristics> {
  const detected = project ?? (await detectProject(repoDir));
  const pkgRaw = await readTextIfExists(path.join(detected.repoDir, 'package.json'));
  const tsconfigRaw = await readTextIfExists(path.join(detected.repoDir, 'tsconfig.json'));
  const pyprojectRaw = await readTextIfExists(path.join(detected.repoDir, 'pyproject.toml'));
  const goModRaw = await readTextIfExists(path.join(detected.repoDir, 'go.mod'));
  const cargoRaw = await readTextIfExists(path.join(detected.repoDir, 'Cargo.toml'));

  const requiresJsExtensionsInImports = Boolean(
    detected.isEsm &&
      tsconfigRaw &&
      /NodeNext|Node16/i.test(tsconfigRaw),
  );

  const hasPytest = Boolean(
    detected.testRunner === 'pytest' || pyprojectRaw?.includes('pytest'),
  );
  const hasVitest = Boolean(pkgRaw?.includes('vitest'));
  const hasJest = Boolean(pkgRaw?.includes('jest'));
  const hasNodeTest = detected.testRunner === 'node:test';
  const hasCargoWorkspace = Boolean(cargoRaw && /\[workspace\]/.test(cargoRaw));

  const goModMatch = goModRaw?.match(/^\s*module\s+(\S+)/m);
  const goModulePath = goModMatch?.[1];

  const frameworks: string[] = [];
  const combinedManifests = [pkgRaw, pyprojectRaw, goModRaw, cargoRaw]
    .filter(Boolean)
    .join('\n');
  for (const fw of [
    'express',
    'fastify',
    'next',
    'fastapi',
    'django',
    'flask',
    'gin',
    'tokio',
    'axum',
  ]) {
    if (new RegExp(`\\b${fw}\\b`, 'i').test(combinedManifests)) {
      frameworks.push(fw);
    }
  }

  const notes: string[] = [];
  if (requiresJsExtensionsInImports) {
    notes.push('TypeScript uses ESM NodeNext: relative imports must end in .js/.mjs.');
  }
  if (detected.primaryLanguage === 'python') {
    notes.push('Python probes must run with PYTHONSAFEPATH=1 and python -P to avoid stdlib shadowing.');
  }
  if (hasCargoWorkspace) {
    notes.push('Rust Cargo workspace detected: scope cargo test using -p <package>.');
  }

  return {
    language: detected.primaryLanguage,
    isEsm: detected.isEsm,
    requiresJsExtensionsInImports,
    hasPytest,
    hasVitest,
    hasJest,
    hasNodeTest,
    hasCargoWorkspace,
    goModulePath,
    frameworks,
    notes,
  };
}

export function auditNote(
  project: DetectedProject,
  heuristics?: SourceHeuristics,
): string {
  const lines = [
    `Project Language: ${project.primaryLanguage} (all: ${project.languages.join(', ') || 'unknown'})`,
    `Package Manager: ${project.packageManager} | Test Runner: ${project.testRunner}`,
  ];
  if (project.typecheckCommand) {
    lines.push(`Typecheck: ${project.typecheckCommand}`);
  }
  if (project.testCommand) {
    lines.push(`Test Command: ${project.testCommand}`);
  }
  if (heuristics && heuristics.notes.length > 0) {
    lines.push(`Heuristics: ${heuristics.notes.join(' ')}`);
  }
  lines.push(
    'Proof-First Rule: Every claimed bug must be backed by a concrete failing probe calling real repository symbols (no mock stand-ins).',
  );
  return lines.join('\n');
}

export function inspectSourceFileHeuristics(
  source: string,
  language: ProjectLanguage,
): string[] {
  const alerts: string[] = [];

  if (language === 'go') {
    if (/float64|float32|\bfloat\b|\bmath\.(?:NaN|Inf|IsNaN|IsInf|Abs|Floor|Ceil)|Threshold|Score|Probability|Ratio|\/\s*(?:[A-Za-z_]\w*)/.test(source)) {
      alerts.push('Arithmetic/IEEE-754: Check for NaN/Inf comparison bypasses (NaN < threshold is false) or division by zero.');
    }
    if (/path\.|filepath\.|CleanPart|Clean|Sanitize|Trim|Strip|Prefix|ReplaceAll|strings\.Trim|strings\.Replace|\bJoin\b|\.join\(|\.\.\/|\/\.\./.test(source)) {
      alerts.push('Path/Sanitization: Audit docstring contracts vs implementation for directory traversal (../, ..\\) and prefix escape.');
    }
    if (/\[\s*(?::\s*[^\]]+-1|[^\]]+:\s*[^\]]+|len\([^)]+\)\s*-)/.test(source) || /runes\[|runeCount|clipLine|termLine|Truncat|substring/.test(source)) {
      alerts.push('Slice/Index Math: Check for negative slice bounds (runes[:max-1] when max <= 0) or empty slice panics.');
    }
    if (/map\[|\.Lock\(\)|chan\b|interface\{\}|any\b/.test(source)) {
      alerts.push('Nil Map/Pointer: Check for assignment to nil map, close on closed channel, or nil pointer dereference.');
    }
  } else if (language === 'typescript' || language === 'javascript') {
    if (/parseFloat|Number\(|Number\.NaN|\bNaN\b|Number\.is(?:NaN|Finite)|Infinity|Math\.(?:floor|ceil|round|abs|max|min)|threshold|score|ratio|\/\s*(?:[A-Za-z_]\w*)/i.test(source)) {
      alerts.push('Arithmetic/IEEE-754: Check for NaN propagation (NaN < x is false), Infinity division, or missing isFinite validation.');
    }
    if (/path\.(?:join|resolve|normalize)|decodeURIComponent|clean|sanitize|strip|replace\(|prefix|\.\.\/|\/\.\./i.test(source)) {
      alerts.push('Path/Sanitization: Test for directory traversal (../, ..\\), root escapes, or unencoded delimiters.');
    }
    if (/\.slice\(|\.substring\(|\.substr\(|\[\s*[^\]]+-\s*1\s*\]|\.length\s*-|\.split\(/i.test(source)) {
      alerts.push('Slice/Index Bounds: Check for negative slice limits (arr.slice(0, max - 1) with max <= 0) or empty array indexing.');
    }
    if (/\?\?|\|\||\?\.|\bdelete\b|JSON\.parse|Object\.assign|__proto__|typeof\b/i.test(source)) {
      alerts.push('Nullish & Fallback Inversion: Check for falsy inversion (0, false, "" overridden by ||) or null/undefined dereference.');
    }
  } else if (language === 'python') {
    if (/float\(|math\.(?:nan|isnan|isinf|isclose)|round\(|threshold|score|ratio|\/\s*(?:[A-Za-z_]\w*)/i.test(source)) {
      alerts.push("Arithmetic/IEEE-754: Check for float('nan') comparison bypasses, division by zero, or json.dumps(NaN) ValueError.");
    }
    if (/os\.path|pathlib|Path\(|urlparse|unquote|normpath|split\(['"/]\)|\.\.\/|\/\.\./i.test(source)) {
      alerts.push('Path/Sanitization: Check for directory traversal or os.path.join overriding base prefix with absolute path.');
    }
    if (/\[\s*:\s*[^\]]+-1\s*\]|\[\s*-[0-9]+\s*\]|\[\s*0\s*\]|\.pop\(|len\([^)]+\)\s*-/i.test(source)) {
      alerts.push('Slice/Index Math: Check for items[:max-1] slicing from end when max <= 0, IndexError on empty list, or KeyError.');
    }
    if (/def\s+\w+\([^)]*=\s*(?:\[\]|\{\}|set\(\))|if\s+not\s+\w+:|\bNone\b|\.get\(/i.test(source)) {
      alerts.push('Mutable Defaults & Truthiness: Check for mutable default argument accumulation or `if not val:` overriding valid 0/False/"".');
    }
  } else if (language === 'rust') {
    if (/f32|f64|NAN|INFINITY|is_nan|partial_cmp|threshold|score|\/\s*(?:[A-Za-z_]\w*)/i.test(source)) {
      alerts.push('Arithmetic/IEEE-754: Check for f64::NAN comparison traps (PartialOrd returns None/false) or division by zero.');
    }
    if (/Path::|PathBuf::|\.join\(|\.strip_prefix\(|clean|sanitize|\.\.\/|\/\.\./i.test(source)) {
      alerts.push("Path/Sanitization: Check for Path::new(base).join('/abs') prefix replacement or traversal escape.");
    }
    if (/\[\s*\.\.\s*[^\]]+-1\s*\]|\[\s*[^\]]+\.\.\s*\]|\.get\(|\.len\(\)\s*-/i.test(source)) {
      alerts.push('Slice/Index Math: Slicing [..max-1] with max <= 0 causes usize subtraction underflow panic.');
    }
    if (/\.unwrap\(|\.expect\(|panic!|unreachable!/i.test(source)) {
      alerts.push('Unchecked Unwrap: Check if None or unexpected input triggers unwrap() panic.');
    }
  }

  return alerts.map((a) => `${a} Report only when a non-test caller can supply the triggering value.`);
}

export async function formatFileAuditHeader(
  repoDir: string,
  project: DetectedProject,
  relPath: string,
  source: string,
): Promise<string> {
  const notes: string[] = [];
  if (project.primaryLanguage === 'go') {
    const pkgMatch = source.match(/^\s*package\s+([A-Za-z_][A-Za-z0-9_]*)/m);
    const goProbe = await goProbeFile(repoDir, relPath);
    const relProbe = path.relative(repoDir, goProbe.filePath).replace(/\\/g, '/');
    notes.push(`Go probe: ${relProbe}, package ${pkgMatch?.[1] ?? goProbe.packageName}, test TestHuntedProbe(t *testing.T)`);
  } else if (project.primaryLanguage === 'rust') {
    const crate = await rustPackage(repoDir, relPath);
    const relProbe = path.relative(repoDir, crate.testFilePath).replace(/\\/g, '/');
    notes.push(`Rust crate \`${crate.packageName}\`, probe ${relProbe}, \`use ${crate.packageName.replace(/-/g, '_')}::...\``);
  } else if (project.primaryLanguage === 'typescript' || project.primaryLanguage === 'javascript') {
    const probeAbs = await resolveProbeFile(repoDir, project, { targetFile: relPath });
    const probeDir = path.dirname(probeAbs);
    const targetAbs = path.resolve(repoDir, relPath);
    let relImport = path.relative(probeDir, targetAbs).replace(/\\/g, '/');
    if (!relImport.startsWith('.')) relImport = `./${relImport}`;
    relImport = relImport.replace(/\.(?:tsx?|mts|cts)$/, '.js');
    notes.push(`Probe import path: \`${relImport}\``);
  }

  const fileHeuristics = inspectSourceFileHeuristics(source, project.primaryLanguage);
  if (fileHeuristics.length > 0) {
    notes.push(`Heuristic Alerts:\n  - ${fileHeuristics.join('\n  - ')}`);
  }
  return notes.join('\n');
}

export function probeInstructions(
  project: DetectedProject,
  targetFile?: string,
  heuristics?: SourceHeuristics,
): string {
  const targetNote = targetFile ? `targeting "${targetFile}"` : 'targeting the real repository module';
  const common = [
    `Write a minimal, self-contained reproduction probe ${targetNote}.`,
    'Import and execute the actual production function/class from the repository.',
    'Do NOT reimplement the buggy function inline and do NOT define mock/fake/stub/dummy classes or patches.',
    'Do NOT call external networks, cloud services, or databases (401/403/ECONNREFUSED failures are rejected).',
    'Do NOT invent NaN, Infinity, or max <= 0 values unless a non-test caller or parser in the repo can produce them.',
    'For path sanitizers, call the function that joins the result and assert the joined path stays under its prefix.',
    'Assert the expected invariant so the probe exits non-zero (fails) on the bug and exits 0 after the fix.',
  ];

  switch (project.primaryLanguage) {
    case 'python':
      common.push(
        'Write a standalone Python script executed directly with `python3 -P <probe.py>` in < 5s.',
        'Do NOT modify `sys.path` and do NOT use pytest fixtures or conftest.',
        'Use `assert actual == expected, "BUG: reason"` or let the real library exception raise inside targetFile.',
      );
      break;
    case 'typescript':
      if (heuristics?.requiresJsExtensionsInImports) {
        common.push('Use `.js` extensions on relative imports to satisfy TypeScript NodeNext resolution.');
      }
      common.push(
        'Use the exact relative import path shown in the file header (e.g. `../src/...`) and `node:assert/strict`.',
        'Do NOT use vitest, jest, or mocha wrappers—write top-level code/assertions executed directly with `tsx`.',
      );
      break;
    case 'go':
      common.push(
        'Write a standard `func TestHuntedProbe(t *testing.T)` in the SAME package clause as the target file (not `package foo_test`).',
        'Let panics happen naturally or fail with `t.Fatalf("BUG: ...")`.',
      );
      break;
    case 'rust':
      common.push(
        'Write an integration test (`#[test] fn hunted_probe() { ... }`) importing the crate (`use <crate_name>::...`).',
        'Do NOT wrap panics in `catch_unwind`; use `assert_eq!(actual, expected, "BUG: ...")` or let panics fire.',
      );
      break;
    default:
      break;
  }

  return common.join('\n');
}

async function resolveOwnTsxBin(): Promise<string | null> {
  try {
    const pkgJson = require.resolve('tsx/package.json');
    const cliPath = path.join(path.dirname(pkgJson), 'dist', 'cli.mjs');
    return (await fileExists(cliPath)) ? cliPath : null;
  } catch {
    return null;
  }
}

export async function findGoModuleRoot(
  repoDir: string,
  targetFile?: string,
): Promise<{ modDir: string; relPkg: string } | null> {
  if (!targetFile) return null;
  const resolvedRepo = path.resolve(repoDir);
  const targetDir = path.dirname(path.resolve(resolvedRepo, targetFile));
  let cursor = targetDir;
  while (cursor === resolvedRepo || cursor.startsWith(`${resolvedRepo}${path.sep}`)) {
    if (await fileExists(path.join(cursor, 'go.mod'))) {
      const modDir = path.relative(resolvedRepo, cursor).replace(/\\/g, '/') || '.';
      const relPkgRaw = path.relative(cursor, targetDir).replace(/\\/g, '/') || '.';
      return {
        modDir,
        relPkg: relPkgRaw === '.' ? '.' : `./${relPkgRaw}`,
      };
    }
    if (cursor === resolvedRepo) break;
    cursor = path.dirname(cursor);
  }
  return null;
}

export async function prepareToolchainWorkspace(
  repoDir: string,
  project?: DetectedProject,
): Promise<PreparedWorkspace> {
  const resolvedProject = project ?? (await detectProject(repoDir));
  const [env, heuristics] = await Promise.all([
    resolveRepoEnv(resolvedProject.repoDir),
    detectSourceHeuristics(resolvedProject.repoDir, resolvedProject),
  ]);

  const notes = [...heuristics.notes];

  // Auto-run `make ensure-placeholder` if present in repo Makefiles (depth <= 3).
  async function scanMakefiles(dir: string, depth: number): Promise<void> {
    if (depth > 3) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'vendor') {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === 'Makefile') {
        const content = await readTextIfExists(full);
        if (content && /^ensure-placeholder:/m.test(content)) {
          try {
            await execFileAsync('make', ['ensure-placeholder'], {
              cwd: dir,
              timeout: 30_000,
              env: env.env,
            });
            notes.push(`Executed \`make ensure-placeholder\` in ${path.relative(resolvedProject.repoDir, dir) || '.'}`);
          } catch {
            // Non-fatal if make target fails in partial env.
          }
        }
      } else if (entry.isDirectory()) {
        await scanMakefiles(full, depth + 1);
      }
    }
  }
  await scanMakefiles(resolvedProject.repoDir, 0);

  const ready = resolvedProject.primaryLanguage !== 'unknown';
  if (!ready) {
    notes.push('No recognized language manifest found; falling back to generic heuristics.');
  }

  return {
    project: resolvedProject,
    env,
    heuristics,
    ready,
    notes,
  };
}

export async function resolveProbeFile(
  repoDir: string,
  project: DetectedProject,
  options: ResolveProbeOptions = {},
): Promise<string> {
  const language = options.language ?? project.primaryLanguage;
  const slug = sanitizeProbeSlug(options.probeName ?? 'spot_probe');

  switch (language) {
    case 'typescript':
      return typescriptProbeFile(repoDir, slug);
    case 'javascript': {
      const ext = project.isEsm ? '.mjs' : '.js';
      const testsDir = path.join(path.resolve(repoDir), 'tests');
      return (await fileExists(testsDir))
        ? path.join(testsDir, `${slug}.probe${ext}`)
        : path.join(path.resolve(repoDir), `${slug}.probe${ext}`);
    }
    case 'go': {
      const goProbe = await goProbeFile(repoDir, options.targetFile, slug);
      return goProbe.filePath;
    }
    case 'rust': {
      const rustPkg = await rustPackage(repoDir, options.targetFile, slug);
      return rustPkg.testFilePath;
    }
    case 'python':
    default: {
      const testsDir = path.join(path.resolve(repoDir), 'tests');
      return (await fileExists(testsDir))
        ? path.join(testsDir, `test_${slug}.py`)
        : path.join(path.resolve(repoDir), `${slug}_probe.py`);
    }
  }
}

export async function buildProbeCommand(
  repoDir: string,
  project: DetectedProject,
  probeFilePath: string,
  options: BuildProbeCommandOptions = {},
): Promise<ProbeCommandSpec> {
  const resolvedRepo = path.resolve(repoDir);
  const resolvedProbe = path.resolve(resolvedRepo, probeFilePath);
  const relProbe = path.relative(resolvedRepo, resolvedProbe) || path.basename(resolvedProbe);
  const env = await resolveRepoEnv(resolvedRepo);
  const ext = path.extname(resolvedProbe).toLowerCase();

  let language: ProjectLanguage = project.primaryLanguage;
  if (ext === '.py') language = 'python';
  else if (['.ts', '.tsx', '.mts', '.cts'].includes(ext)) language = 'typescript';
  else if (['.js', '.jsx', '.mjs', '.cjs'].includes(ext)) language = 'javascript';
  else if (ext === '.go') language = 'go';
  else if (ext === '.rs') language = 'rust';

  let command: string;

  switch (language) {
    case 'python': {
      const rawCmd = options.useModuleRun
        ? `pytest ${relProbe}`
        : `python3 ${relProbe}`;
      command = normalizeCommandWithVenv(rawCmd, env);
      break;
    }
    case 'typescript': {
      const localTsx = path.join(resolvedRepo, 'node_modules', '.bin', 'tsx');
      if (await fileExists(localTsx)) {
        command = `"${localTsx}" ${relProbe}`;
      } else {
        const ownTsx = await resolveOwnTsxBin();
        command = ownTsx
          ? `node "${ownTsx}" ${relProbe}`
          : `node --experimental-strip-types ${relProbe}`;
      }
      break;
    }
    case 'javascript': {
      command = `node ${relProbe}`;
      break;
    }
    case 'go': {
      const goMod = await findGoModuleRoot(resolvedRepo, relProbe);
      const runFlag = options.testName ? `-run ${options.testName} ` : '';
      if (goMod && goMod.modDir !== '.') {
        command = `go test -C "${goMod.modDir}" -v -count=1 ${runFlag}${goMod.relPkg}`;
      } else {
        const relDir = path.posix.dirname(relProbe.replace(/\\/g, '/'));
        const pkgTarget = relDir === '.' ? '.' : `./${relDir}`;
        command = `go test -v ${runFlag}${pkgTarget}`;
      }
      break;
    }
    case 'rust': {
      const rustPkg = await rustPackage(resolvedRepo, resolvedProbe);
      const pkgName = options.rustPackageName ?? rustPkg.packageName;
      const testStem = path.basename(resolvedProbe, '.rs');
      const relManifest = path.relative(resolvedRepo, rustPkg.manifestPath).replace(/\\/g, '/');
      if (rustPkg.isWorkspace || options.rustPackageName) {
        command = `cargo test -p ${pkgName} --test ${testStem} -- --nocapture`;
      } else if (relManifest && relManifest !== 'Cargo.toml') {
        command = `cargo test --manifest-path "${relManifest}" --test ${testStem} -- --nocapture`;
      } else {
        command = `cargo test --test ${testStem} -- --nocapture`;
      }
      break;
    }
    default: {
      command = `node ${relProbe}`;
      break;
    }
  }

  return {
    command,
    cwd: resolvedRepo,
    language,
    probeFilePath: resolvedProbe,
    timeoutMs: commandTimeoutMs('probe', language),
  };
}

export function isEnvironmentalProbeFailure(output: string): {
  isEnvironmental: boolean;
  isRemoteAuth: boolean;
  reason?: string;
} {
  for (const entry of ENVIRONMENTAL_PATTERNS) {
    if (entry.pattern.test(output)) {
      return {
        isEnvironmental: true,
        isRemoteAuth: entry.isAuth,
        reason: entry.label,
      };
    }
  }
  return { isEnvironmental: false, isRemoteAuth: false };
}

const FAKE_STAND_IN_RE =
  /\b(?:MagicMock|AsyncMock|NonCallableMock|PropertyMock|unittest\.mock|monkeypatch|mocker|@patch)\b|(?:^|\n)\s*(?:class|struct|type)\s+\w*(?:Mock|Fake|Stub|Dummy)\w*/;

function standInsDefinedByProbe(source: string): string[] {
  const names = new Set<string>();
  for (const m of source.matchAll(/^\s*(?:class|struct)\s+([A-Za-z_]\w*)/gm)) {
    if (m[1]) names.add(m[1]);
  }
  for (const m of source.matchAll(/^\s*type\s+([A-Za-z_]\w*)\s+struct\b/gm)) {
    if (m[1]) names.add(m[1]);
  }
  for (const m of source.matchAll(/\btype\(\s*["']([A-Za-z_]\w*)["']/g)) {
    if (m[1]) names.add(m[1]);
  }
  return [...names];
}

function isBehaviorAssertionOutput(trace: string): boolean {
  return /AssertionError|ERR_ASSERTION|--- FAIL:|assertion failed|assertion `left|left:\s*|right:\s*|expected\b.*\breceived\b|FAILED \(failures=\d+\)/i.test(
    trace,
  );
}

function traceEntersTarget(trace: string, targetFile: string): boolean {
  const normTarget = targetFile.replace(/\\/g, '/').replace(/^\.\//, '');
  const normTrace = trace.replace(/\\/g, '/');
  if (normTrace.includes(normTarget)) return true;
  const parts = normTarget.split('/').filter(Boolean);
  if (parts.length >= 2 && normTrace.includes(parts.slice(-2).join('/'))) return true;
  const base = path.posix.basename(normTarget);
  return base.length > 3 && normTrace.includes(`/${base}`);
}

function probeTouchesLibrary(probeContent: string, targetFile?: string): boolean {
  if (targetFile) {
    const stem = path.posix.basename(targetFile).replace(/\.[^.]+$/, '');
    if (stem.length >= 3 && probeContent.toLowerCase().includes(stem.toLowerCase())) {
      return true;
    }
  }
  const ignored =
    /^(assert|expect|require|check|refute|it|test|describe|fatal|errorf|fatalf|error|log|logf|run|skip|equal|strictEqual|deepStrictEqual)$/i;
  for (const match of probeContent.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    if (match[1] && !ignored.test(match[1])) return true;
  }
  return false;
}

function detectMockStandin(
  probeContent: string,
  targetFile?: string,
  targetSymbol?: string,
): { isMockStandin: boolean; reason?: string } {
  const explicitFake = probeContent.match(FAKE_STAND_IN_RE)?.[0]?.trim();
  if (explicitFake) {
    return {
      isMockStandin: true,
      reason: `Probe defines or uses a mock stand-in (${explicitFake}) instead of real repository code.`,
    };
  }

  const normalizedTarget = targetFile?.replace(/\\/g, '/').replace(/^\.\//, '');
  const isSamePackageGoProbe =
    Boolean(normalizedTarget?.endsWith('.go')) &&
    /^\s*package\s+(?!\w+_test\b)[A-Za-z_]\w*/m.test(probeContent);

  const hasRealImport = (() => {
    if (isSamePackageGoProbe) {
      // Same-package Go *_test.go files access symbols in the target package directly without importing targetFile.
      return true;
    }

    const importLines = probeContent
      .split(/\r?\n/)
      .filter((line) => /^\s*(?:import|from|require\(|use\s+)/.test(line));

    if (normalizedTarget) {
      const stem = path.posix
        .basename(normalizedTarget, path.posix.extname(normalizedTarget))
        .replace(/[^a-zA-Z0-9_-]/g, '');
      if (stem && importLines.some((line) => line.includes(stem))) {
        return true;
      }

      // Recognize monorepo package names from path segments (e.g. src/postgrest/src/postgrest/request_builder.py -> postgrest).
      const ignoredSegments = new Set([
        'src',
        'lib',
        'pkg',
        'internal',
        'cmd',
        'app',
        'apps',
        'packages',
        'tests',
        'test',
        '__tests__',
        '.',
      ]);
      const pkgSegments = normalizedTarget
        .split('/')
        .slice(0, -1)
        .filter((seg) => seg.length >= 2 && !ignoredSegments.has(seg) && !seg.startsWith('_'))
        .map((seg) => seg.replace(/-/g, '_'));
      if (
        pkgSegments.some((pkg) => {
          const pkgRe = new RegExp(`\\b${pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
          return importLines.some((line) => pkgRe.test(line));
        })
      ) {
        return true;
      }

      if (
        probeContent.includes(normalizedTarget) ||
        (stem && new RegExp(`["'\`./]${stem}["'\`./]`).test(probeContent))
      ) {
        return true;
      }
    }

    // Check Go package / crate usage / relative imports if no explicit import line matched stem.
    return importLines.some(
      (line) =>
        /\.\.?\//.test(line) ||
        /\bsrc\b/.test(line) ||
        /\bcrate::/.test(line),
    );
  })();

  // If the probe redefines the target symbol locally instead of importing it, reject as a stand-in.
  if (targetSymbol) {
    const escaped = targetSymbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const localRedefinition = new RegExp(
      `(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?(?:function|def|func|fn|class|const)\\s+${escaped}\\b`,
    ).test(probeContent);

    if (localRedefinition && !isSamePackageGoProbe && !hasRealImport) {
      return {
        isMockStandin: true,
        reason: `Probe redefines "${targetSymbol}" locally instead of importing it from "${targetFile ?? 'repository'}".`,
      };
    }

    const mocksTargetSymbol = new RegExp(
      `(?:jest\\.fn|vi\\.fn|mock\\.patch|MagicMock|sinon\\.stub)\\([^\\n]*${escaped}`,
    ).test(probeContent);
    if (mocksTargetSymbol) {
      return {
        isMockStandin: true,
        reason: `Probe mocks out target symbol "${targetSymbol}" instead of exercising real code.`,
      };
    }
  }

  // Generic stand-in heuristics: stub/fake/mock stand-in comments or local mock implementation without importing targetFile.
  if (targetFile && !hasRealImport) {
    const probeWithoutTestEntrypoints = probeContent
      .replace(/\bfunc\s+Test[A-Za-z0-9_]*\s*\(/g, 'TEST_ENTRY(')
      .replace(/\b(?:async\s+)?def\s+(?:main|test_[A-Za-z0-9_]*)\s*\(/g, 'TEST_ENTRY(')
      .replace(/\bfn\s+(?:hunted_probe|test_[A-Za-z0-9_]*)\s*\(/g, 'TEST_ENTRY(');
    if (
      /\b(?:mock|stub|fake|stand-?in|reimplement)\b/i.test(probeContent) ||
      /(?:function|def|func|fn)\s+\w+/.test(probeWithoutTestEntrypoints)
    ) {
      return {
        isMockStandin: true,
        reason: `Probe does not import target module "${targetFile}" and appears to use a local stand-in.`,
      };
    }
  }

  return { isMockStandin: false };
}

export function assessProbeFailure(
  input: AssessProbeFailureInput,
): ProbeFailureAssessment {
  const combinedOutput = `${input.stdout}\n${input.stderr}`.trim();

  if (input.probeContent) {
    const mockCheck = detectMockStandin(
      input.probeContent,
      input.targetFile,
      input.targetSymbol,
    );
    if (mockCheck.isMockStandin) {
      return {
        valid: false,
        category: 'mock_standin',
        reason: mockCheck.reason ?? 'Probe uses a mock stand-in instead of real repository code.',
        environmental: false,
        mockStandin: true,
      };
    }
  }

  const envCheck = isEnvironmentalProbeFailure(combinedOutput);
  if (envCheck.isEnvironmental) {
    return {
      valid: false,
      category: envCheck.isRemoteAuth
        ? 'remote_auth_failure'
        : 'environmental_failure',
      reason: envCheck.reason ?? 'Environmental failure during probe execution.',
      environmental: true,
      mockStandin: false,
    };
  }

  if (input.exitCode === 0) {
    return {
      valid: false,
      category: 'passed_unexpectedly',
      reason: 'Probe exited with code 0 and failed to reproduce the bug.',
      environmental: false,
      mockStandin: false,
    };
  }

  for (const compileRe of PROBE_COMPILE_PATTERNS) {
    if (compileRe.test(combinedOutput)) {
      return {
        valid: false,
        category: 'probe_syntax_or_compile_error',
        reason: 'Probe failed to compile or parse rather than reproducing a runtime bug.',
        environmental: false,
        mockStandin: false,
      };
    }
  }

  if (!combinedOutput) {
    return {
      valid: false,
      category: 'insufficient_evidence',
      reason: 'Probe exited non-zero without producing any stdout/stderr trace.',
      environmental: false,
      mockStandin: false,
    };
  }

  if (input.probeContent) {
    const citedStandIn = standInsDefinedByProbe(input.probeContent).find(
      (name) =>
        combinedOutput.includes(`'${name}'`) ||
        combinedOutput.includes(`"${name}"`) ||
        new RegExp(`\\b${name}\\b.*(?:object|type|struct)`).test(combinedOutput),
    );
    if (citedStandIn) {
      return {
        valid: false,
        category: 'mock_standin',
        reason: `Failure trace cites probe-defined stand-in type "${citedStandIn}" rather than a library bug.`,
        environmental: false,
        mockStandin: true,
      };
    }
  }

  const isAssertion = isBehaviorAssertionOutput(combinedOutput);
  if (isAssertion && input.probeContent && !probeTouchesLibrary(input.probeContent, input.targetFile)) {
    return {
      valid: false,
      category: 'insufficient_evidence',
      reason: 'Assertion does not call the target library (constant assertion is not a bug).',
      environmental: false,
      mockStandin: false,
    };
  }
  if (
    isAssertion &&
    (/\bgenerated probe failed:\s*$/im.test(combinedOutput) ||
      (input.probeContent && /\bt\.(?:Fatalf|Errorf)\s*\(\s*["'`]generated probe failed\b/i.test(input.probeContent)))
  ) {
    return {
      valid: false,
      category: 'insufficient_evidence',
      reason: 'Probe emitted generic placeholder failure ("generated probe failed") instead of asserting a concrete invariant.',
      environmental: false,
      mockStandin: false,
    };
  }

  if (
    !isAssertion &&
    input.targetFile &&
    input.probeFilePath &&
    !traceEntersTarget(combinedOutput, input.targetFile)
  ) {
    return {
      valid: false,
      category: 'insufficient_evidence',
      reason: `Failure traceback never entered target file "${input.targetFile}".`,
      environmental: false,
      mockStandin: false,
    };
  }

  if (input.expectedErrorPattern) {
    const matches =
      typeof input.expectedErrorPattern === 'string'
        ? combinedOutput.includes(input.expectedErrorPattern)
        : input.expectedErrorPattern.test(combinedOutput);
    if (!matches) {
      return {
        valid: false,
        category: 'insufficient_evidence',
        reason: 'Probe output did not match the expected failure signature.',
        environmental: false,
        mockStandin: false,
      };
    }
  }

  return {
    valid: true,
    category: 'genuine_failure',
    reason: 'Probe reproduced a genuine non-environmental failure against real repository code.',
    environmental: false,
    mockStandin: false,
  };
}

function isEntrypointPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(normalized);
  return (
    /^(?:index|main|app|server|cli|__main__|mod|lib)\.[^.]+$/.test(base) ||
    normalized.includes('/routes/') ||
    normalized.includes('/handlers/') ||
    normalized.includes('/cmd/') ||
    normalized.includes('/bin/')
  );
}

export function extractGoProbeTestName(probeContent?: string): string | undefined {
  if (!probeContent) return undefined;
  if (/\bfunc\s+TestHuntedProbe\s*\(/.test(probeContent)) {
    return 'TestHuntedProbe';
  }
  const match = probeContent.match(/\bfunc\s+(Test[A-Za-z0-9_]+)\s*\(/);
  return match?.[1];
}

export function extractSymbolIdentifier(rawSymbol?: string): string {
  const trimmed = rawSymbol?.trim() ?? '';
  if (!trimmed) return '';
  if (/^[A-Za-z_$][\w$]*$/.test(trimmed)) return trimmed;
  // Prefer rightmost identifier for dotted or Go receiver forms (e.g. Client.select, (*Installer).Install).
  const memberMatch = trimmed.match(/(?:^|[.)])([A-Za-z_$][A-Za-z0-9_$]*)$/);
  if (memberMatch?.[1]) return memberMatch[1];
  return trimmed.match(/\b([A-Za-z_$][A-Za-z0-9_$]{2,})\b/)?.[1] ?? '';
}

async function collectRepoSourceFiles(
  repoDir: string,
  maxFiles: number,
): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z'], {
      cwd: repoDir,
      maxBuffer: 20 * 1024 * 1024,
    });
    const tracked = stdout
      .split('\0')
      .map((entry) => entry.replace(/\\/g, '/'))
      .filter((rel) => rel && isHuntSource(rel));
    if (tracked.length > 0) {
      return tracked.slice(0, maxFiles);
    }
  } catch {
    // Non-git temp dir; fall back to filesystem walk.
  }

  const results: string[] = [];

  async function walk(dir: string): Promise<void> {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(repoDir, fullPath).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        if (
          entry.name.startsWith('.') ||
          ['node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__', '.venv', 'venv', 'tests', 'test', '__tests__'].includes(
            entry.name,
          )
        ) {
          continue;
        }
        await walk(fullPath);
      } else if (entry.isFile() && isHuntSource(rel)) {
        results.push(rel);
      }
    }
  }

  await walk(repoDir);
  return results;
}

export async function assessReachability(
  repoDir: string,
  targetFile: string,
  targetSymbol: string,
  options: AssessReachabilityOptions = {},
): Promise<ReachabilityAssessment> {
  const resolvedRepo = path.resolve(repoDir);
  const normalizedTarget = targetFile.replace(/\\/g, '/').replace(/^\.\//, '');
  const isTargetEntrypoint = isEntrypointPath(normalizedTarget);

  const fileCache = new Map<string, string>();
  if (options.files) {
    for (const [k, v] of Object.entries(options.files)) {
      fileCache.set(k.replace(/\\/g, '/').replace(/^\.\//, ''), v);
    }
  }

  const getContent = async (relPath: string): Promise<string | null> => {
    const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (fileCache.has(norm)) {
      return fileCache.get(norm) ?? null;
    }
    const content = await readTextIfExists(path.join(resolvedRepo, norm));
    if (content !== null) {
      fileCache.set(norm, content);
    }
    return content;
  };

  const targetContent = await getContent(normalizedTarget);
  if (targetContent === null) {
    return {
      reachable: false,
      targetFile: normalizedTarget,
      targetSymbol,
      definedInTarget: false,
      isExported: false,
      isEntrypoint: isTargetEntrypoint,
      callers: [],
      reason: `Target file "${normalizedTarget}" could not be read.`,
    };
  }

  const escapedSym = targetSymbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const defRe = new RegExp(
    `(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?(?:function\\s+${escapedSym}\\b|class\\s+${escapedSym}\\b|(?:const|let|var)\\s+${escapedSym}\\s*=|def\\s+${escapedSym}\\s*\\(|func\\s+(?:\\([^)]*\\)\\s*)?${escapedSym}\\s*\\(|(?:pub\\s+)?(?:async\\s+)?fn\\s+${escapedSym}\\b)`,
  );
  const defLineIdx = targetContent
    .split(/\r?\n/)
    .findIndex((line) => defRe.test(line));
  const definedInTarget = defLineIdx !== -1 || new RegExp(`\\b${escapedSym}\\b`).test(targetContent);

  const isExported =
    new RegExp(
      `export\\s+(?:default\\s+)?(?:async\\s+)?(?:function|class|const|let|var)?\\s*${escapedSym}\\b|export\\s*\\{[^}]*\\b${escapedSym}\\b`,
    ).test(targetContent) ||
    new RegExp(`\\bpub\\s+(?:async\\s+)?fn\\s+${escapedSym}\\b`).test(targetContent) ||
    /^[A-Z]/.test(targetSymbol) && normalizedTarget.endsWith('.go') && definedInTarget ||
    (normalizedTarget.endsWith('.py') && !targetSymbol.startsWith('_') && definedInTarget);

  const candidateFiles =
    options.candidateFiles ??
    (options.files
      ? Object.keys(options.files).filter((f) => isHuntSource(f))
      : await collectRepoSourceFiles(resolvedRepo, options.maxFiles ?? 2000));

  const callRe = new RegExp(`\\b${escapedSym}\\s*\\(`);
  const callers: CallerReference[] = [];

  for (const relFile of candidateFiles) {
    const normFile = relFile.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!isHuntSource(normFile)) continue;

    const content = await getContent(normFile);
    if (!content) continue;

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i]!;
      const trimmed = lineText.trim();
      if (
        !trimmed ||
        trimmed.startsWith('//') ||
        trimmed.startsWith('#') ||
        trimmed.startsWith('*')
      ) {
        continue;
      }
      if (normFile === normalizedTarget && i === defLineIdx) {
        continue;
      }
      if (defRe.test(lineText)) {
        continue;
      }
      if (callRe.test(lineText)) {
        callers.push({
          file: normFile,
          line: i + 1,
          snippet: trimmed,
          isEntrypoint: isEntrypointPath(normFile),
        });
      }
    }
  }

  const hasEntrypointCaller = callers.some((c) => c.isEntrypoint);
  let reachable =
    definedInTarget &&
    (callers.length > 0 || isTargetEntrypoint || isExported);

  let reason: string;
  if (!definedInTarget) {
    reason = `Symbol "${targetSymbol}" was not found in "${normalizedTarget}".`;
  } else if (callers.length > 0) {
    reason = `Found ${callers.length} static caller(s)${hasEntrypointCaller ? ' including entrypoint caller(s)' : ''}.`;
  } else if (isTargetEntrypoint) {
    reason = `Symbol is defined inside entrypoint "${normalizedTarget}".`;
  } else if (isExported) {
    reason = `Symbol "${targetSymbol}" is part of the exported public surface of "${normalizedTarget}".`;
  } else {
    reason = `Unexported symbol "${targetSymbol}" in "${normalizedTarget}" has zero static callers in production source.`;
  }

  if (reachable && options.probeContent) {
    const probe = options.probeContent;
    const nonFiniteInProbe =
      /math\.NaN\s*\(|math\.Inf\s*\(|float\(\s*['"](?:nan|[-+]?inf)['"]\s*\)|Number\.NaN\b|f(?:32|64)::NAN\b|f(?:32|64)::INFINITY\b|(?:[(,]\s*)NaN\s*[,)]|(?:[(,]\s*)Infinity\s*[,)]/;
    const nonFiniteProducer =
      /math\.NaN\s*\(|math\.Inf\s*\(|float\(\s*['"](?:nan|[-+]?inf)['"]\s*\)|Number\.NaN\b|f(?:32|64)::NAN\b|strconv\.ParseFloat\s*\(|parseFloat\s*\(|ParseFloat\s*\(/;
    if (nonFiniteInProbe.test(probe)) {
      const relevantSources = [targetContent];
      for (const caller of callers) {
        const c = await getContent(caller.file);
        if (c) relevantSources.push(c);
      }
      if (!nonFiniteProducer.test(relevantSources.join('\n'))) {
        reachable = false;
        reason =
          'Probe injects NaN/Inf directly, and no non-test caller or parser in production code produces non-finite floats.';
      }
    }

    const negOrZeroArg = new RegExp(`\\b${escapedSym}\\s*\\([^)]*\\b(?:-?\\d+)\\b`).exec(probe);
    if (reachable && negOrZeroArg && callers.length > 0) {
      const probeUsesNonPositive = new RegExp(
        `\\b${escapedSym}\\s*\\([^)]*(?:,\\s*(?:0|-\\d+)\\s*[,)])`,
      ).test(probe);
      if (probeUsesNonPositive) {
        const allPositiveLiterals = callers.every((c) =>
          /,\s*[1-9]\d*\s*[,)]/.test(c.snippet),
        );
        if (allPositiveLiterals) {
          reachable = false;
          reason = `Every non-test caller of "${targetSymbol}" passes a positive literal; non-positive bound in probe is unreachable.`;
        }
      }
    }

    const traversalInProbe = /\.\.\/|\.\.\\/.test(probe);
    const joinerRe =
      /path\.Join\s*\(|filepath\.Join\s*\(|path\.join\s*\(|os\.path\.join\s*\(|os\.path\.normpath\s*\(|Path::new\b/;
    if (reachable && traversalInProbe && !joinerRe.test(probe) && !joinerRe.test(targetContent)) {
      const callerJoins = (
        await Promise.all(callers.map((c) => getContent(c.file)))
      ).some((src) => Boolean(src && joinerRe.test(src)));
      if (callerJoins) {
        reachable = false;
        reason = `Probe passes traversal input to "${targetSymbol}" without asserting on the downstream joined path.`;
      }
    }
  }

  return {
    reachable,
    targetFile: normalizedTarget,
    targetSymbol,
    definedInTarget,
    isExported,
    isEntrypoint: isTargetEntrypoint || hasEntrypointCaller,
    callers,
    reason,
  };
}
