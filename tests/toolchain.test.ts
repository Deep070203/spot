import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  assessProbeFailure,
  assessReachability,
  auditNote,
  buildProbeCommand,
  commandTimeoutMs,
  detectProject,
  detectSourceHeuristics,
  extractGoProbeTestName,
  extractSymbolIdentifier,
  goProbeFile,
  huntExtensions,
  isEnvironmentalProbeFailure,
  prepareToolchainWorkspace,
  probeInstructions,
  resolveProbeFile,
  rustPackage,
  typescriptProbeFile,
} from '../src/utils/toolchain.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(
    tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('Phase 4: Multi-language project detection and probe command building', () => {
  it('detects TypeScript ESM projects and builds tsx probe commands', async () => {
    const repoDir = await makeTempDir('spot-ts-');
    await fs.mkdir(path.join(repoDir, 'tests'), { recursive: true });
    await fs.mkdir(path.join(repoDir, 'node_modules', '.bin'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repoDir, 'node_modules', '.bin', 'tsx'),
      '#!/bin/sh\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({
        name: 'demo-ts',
        type: 'module',
        scripts: { test: 'tsx --test', typecheck: 'tsc --noEmit' },
        devDependencies: { typescript: '^5.8.0', tsx: '^4.19.0' },
      }),
    );
    await fs.writeFile(
      path.join(repoDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'NodeNext' } }),
    );

    const project = await detectProject(repoDir);
    assert.equal(project.primaryLanguage, 'typescript');
    assert.equal(project.isEsm, true);
    assert.deepEqual(huntExtensions(project), ['.ts', '.tsx', '.mts', '.cts']);
    assert.ok(commandTimeoutMs('probe', 'typescript') > 0);

    const probePath = await typescriptProbeFile(repoDir, 'null-clamp');
    assert.ok(probePath.endsWith(path.join('tests', 'null_clamp.probe.mts')));

    const cmd = await buildProbeCommand(repoDir, project, probePath);
    assert.match(cmd.command, /tsx/);
    assert.match(cmd.command, /null_clamp\.probe\.mts/);

    const workspace = await prepareToolchainWorkspace(repoDir, project);
    assert.equal(workspace.ready, true);
    assert.equal(workspace.heuristics.requiresJsExtensionsInImports, true);
    assert.match(auditNote(project, workspace.heuristics), /NodeNext/);
    assert.match(
      probeInstructions(project, 'src/parser.ts', workspace.heuristics),
      /\.js/,
    );
  });

  it('detects Go modules, resolves package probe files, and builds go test commands', async () => {
    const repoDir = await makeTempDir('spot-go-');
    await fs.mkdir(path.join(repoDir, 'pkg', 'router'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'go.mod'),
      'module github.com/acme/gateway\n\ngo 1.23\n',
    );
    await fs.writeFile(
      path.join(repoDir, 'pkg', 'router', 'router.go'),
      'package router\n\nfunc Match(p string) bool { return false }\n',
    );

    const project = await detectProject(repoDir);
    assert.equal(project.primaryLanguage, 'go');
    assert.deepEqual(huntExtensions(project), ['.go']);

    const goProbe = await goProbeFile(repoDir, 'pkg/router/router.go', 'match_bug');
    assert.equal(goProbe.packageName, 'router');
    assert.ok(goProbe.filePath.endsWith(path.join('pkg', 'router', 'match_bug_test.go')));

    const cmd = await buildProbeCommand(repoDir, project, goProbe.filePath, {
      testName: 'TestSpotProbeMatchBug',
    });
    assert.equal(
      cmd.command,
      'go test -v -run TestSpotProbeMatchBug ./pkg/router',
    );
  });

  it('detects Cargo workspaces, resolves crate package names, and builds cargo test commands', async () => {
    const repoDir = await makeTempDir('spot-rust-');
    await fs.mkdir(path.join(repoDir, 'crates', 'core', 'src'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(repoDir, 'Cargo.toml'),
      '[workspace]\nmembers = ["crates/core"]\n',
    );
    await fs.writeFile(
      path.join(repoDir, 'crates', 'core', 'Cargo.toml'),
      '[package]\nname = "acme-core"\nversion = "0.1.0"\n',
    );
    await fs.writeFile(
      path.join(repoDir, 'crates', 'core', 'src', 'lib.rs'),
      'pub fn parse() -> usize { 0 }\n',
    );

    const project = await detectProject(repoDir);
    assert.equal(project.primaryLanguage, 'rust');
    assert.ok(
      commandTimeoutMs('test', 'rust') > commandTimeoutMs('test', 'typescript'),
    );

    const heuristics = await detectSourceHeuristics(repoDir, project);
    assert.equal(heuristics.hasCargoWorkspace, true);

    const pkg = await rustPackage(repoDir, 'crates/core/src/lib.rs', 'parse_zero');
    assert.equal(pkg.packageName, 'acme-core');
    assert.equal(pkg.isWorkspace, true);

    const resolvedProbe = await resolveProbeFile(repoDir, project, {
      targetFile: 'crates/core/src/lib.rs',
      probeName: 'parse_zero',
    });
    assert.ok(
      resolvedProbe.endsWith(path.join('crates', 'core', 'tests', 'parse_zero.rs')),
    );

    const cmd = await buildProbeCommand(repoDir, project, resolvedProbe);
    assert.equal(
      cmd.command,
      'cargo test -p acme-core --test parse_zero -- --nocapture',
    );
  });

  it('prefers dominant source language over a root tooling package.json', async () => {
    const pyMonorepo = await makeTempDir('spot-py-rootpkg-');
    await fs.mkdir(path.join(pyMonorepo, 'src', 'pkg', 'src', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(pyMonorepo, 'package.json'), '{"name":"tooling","private":true}');
    await fs.writeFile(path.join(pyMonorepo, 'pyproject.toml'), '[project]\nname = "demo"\n');
    await fs.writeFile(path.join(pyMonorepo, 'src', 'pkg', 'src', 'pkg', 'a.py'), 'def f(): return 1\n');
    await fs.writeFile(path.join(pyMonorepo, 'src', 'pkg', 'src', 'pkg', 'b.py'), 'def g(): return 2\n');

    const pyProj = await detectProject(pyMonorepo);
    assert.equal(pyProj.primaryLanguage, 'python');

    const goMonorepo = await makeTempDir('spot-go-rootpkg-');
    await fs.mkdir(path.join(goMonorepo, 'cli', 'app'), { recursive: true });
    await fs.writeFile(path.join(goMonorepo, 'package.json'), '{"name":"workspace","private":true}');
    await fs.writeFile(path.join(goMonorepo, 'cli', 'app', 'go.mod'), 'module example.com/app\ngo 1.23\n');
    await fs.writeFile(path.join(goMonorepo, 'cli', 'app', 'main.go'), 'package main\nfunc main() {}\n');
    await fs.writeFile(path.join(goMonorepo, 'cli', 'app', 'util.go'), 'package main\nfunc helper() {}\n');

    const goProj = await detectProject(goMonorepo);
    assert.equal(goProj.primaryLanguage, 'go');
  });
});

describe('Phase 4: Anti-False-Positive Filter & Static Reachability', () => {
  it('rejects mock stand-ins, remote 401/403 errors, and environmental failures while accepting real bugs', () => {
    // 1. Mock stand-in: redefines target function locally without importing target module
    const mockResult = assessProbeFailure({
      language: 'typescript',
      exitCode: 1,
      stdout: '',
      stderr: 'AssertionError: expected 0 to equal 3000',
      targetFile: 'src/config.ts',
      targetSymbol: 'resolvePort',
      probeContent: `
        function resolvePort(port?: number) { return port || 3000; }
        if (resolvePort(0) !== 0) throw new Error('failed');
      `,
    });
    assert.equal(mockResult.valid, false);
    assert.equal(mockResult.mockStandin, true);
    assert.equal(mockResult.category, 'mock_standin');

    // 2. Remote 401/403 failure
    const authEnv = isEnvironmentalProbeFailure(
      'HttpError: Request failed with status code 401 Unauthorized',
    );
    assert.equal(authEnv.isEnvironmental, true);
    assert.equal(authEnv.isRemoteAuth, true);

    const authResult = assessProbeFailure({
      language: 'typescript',
      exitCode: 1,
      stdout: '',
      stderr: 'HTTP 403 Forbidden: Bad credentials',
      targetFile: 'src/client.ts',
      targetSymbol: 'fetchIssues',
      probeContent: `import { fetchIssues } from '../src/client.js'; await fetchIssues();`,
    });
    assert.equal(authResult.valid, false);
    assert.equal(authResult.environmental, true);
    assert.equal(authResult.category, 'remote_auth_failure');

    // 3. Probe syntax/compile error
    const compileResult = assessProbeFailure({
      language: 'typescript',
      exitCode: 1,
      stdout: '',
      stderr: 'src/probe.ts(3,1): error TS2304: Cannot find name "foo".',
      targetFile: 'src/parser.ts',
      targetSymbol: 'parse',
      probeContent: `import { parse } from '../src/parser.js'; foo();`,
    });
    assert.equal(compileResult.valid, false);
    assert.equal(compileResult.category, 'probe_syntax_or_compile_error');

    // 4. Genuine bug reproduction calling real imported code
    const realResult = assessProbeFailure({
      language: 'typescript',
      exitCode: 1,
      stdout: '',
      stderr: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n3000 !== 0',
      targetFile: 'src/config.ts',
      targetSymbol: 'resolvePort',
      probeContent: `
        import assert from 'node:assert/strict';
        import { resolvePort } from '../src/config.js';
        assert.equal(resolvePort(0), 0);
      `,
    });
    assert.equal(realResult.valid, true);
    assert.equal(realResult.category, 'genuine_failure');
  });

  it('distinguishes reachable production symbols from unreachable dead code', async () => {
    const files: Record<string, string> = {
      'src/index.ts': `
        import { handleRequest } from './router.js';
        export function start() { return handleRequest('/ping'); }
      `,
      'src/router.ts': `
        import { parseHeader } from './parser.js';
        export function handleRequest(path: string) {
          return parseHeader(path);
        }
      `,
      'src/parser.ts': `
        export function parseHeader(raw: string) {
          return raw.trim();
        }
        function unusedInternalHelper(x: string) {
          return x || 'default';
        }
      `,
      'tests/parser.test.ts': `
        // Test mentions unusedInternalHelper only in test file, should be ignored
        unusedInternalHelper('a');
      `,
    };

    const reachable = await assessReachability(
      '/tmp/fake-repo',
      'src/parser.ts',
      'parseHeader',
      { files },
    );
    assert.equal(reachable.reachable, true);
    assert.equal(reachable.isExported, true);
    assert.equal(reachable.callers.length, 1);
    assert.equal(reachable.callers[0]?.file, 'src/router.ts');

    const unreachable = await assessReachability(
      '/tmp/fake-repo',
      'src/parser.ts',
      'unusedInternalHelper',
      { files },
    );
    assert.equal(unreachable.reachable, false);
    assert.equal(unreachable.isExported, false);
    assert.equal(unreachable.callers.length, 0);
  });

  it('rejects probe-invented NaN, positive-literal-only slices, and unentered traces', async () => {
    const nanFiles: Record<string, string> = {
      'src/score.ts': `export function promote(score: number): boolean { return score >= 0.6; }`,
      'src/runner.ts': `import { promote } from './score.js'; export function check(n: number) { return promote(n); }`,
    };
    const nanReach = await assessReachability(
      '/tmp/fake-nan',
      'src/score.ts',
      'promote',
      {
        files: nanFiles,
        probeContent: `import { promote } from './score.js'; if (promote(Number.NaN)) throw new Error('nan');`,
      },
    );
    assert.equal(nanReach.reachable, false);
    assert.match(nanReach.reason, /NaN\/Inf/i);

    const sliceFiles: Record<string, string> = {
      'src/clip.ts': `export function clipLine(s: string, max: number) { return s.slice(0, max - 1); }`,
      'src/ui.ts': `import { clipLine } from './clip.js'; export const render = (s: string) => clipLine(s, 40);`,
    };
    const sliceReach = await assessReachability(
      '/tmp/fake-slice',
      'src/clip.ts',
      'clipLine',
      {
        files: sliceFiles,
        probeContent: `import { clipLine } from './clip.js'; clipLine('hello', 0);`,
      },
    );
    assert.equal(sliceReach.reachable, false);
    assert.match(sliceReach.reason, /positive literal/i);

    const noTargetTrace = assessProbeFailure({
      language: 'python',
      exitCode: 1,
      stdout: '',
      stderr: 'Traceback (most recent call last):\n  File "probe.py", line 2\nTypeError: probe bug',
      probeFilePath: 'tests/probe.py',
      targetFile: 'src/demo/lists.py',
      targetSymbol: 'first',
      probeContent: `from demo.lists import first\nraise TypeError('probe bug')`,
    });
    assert.equal(noTargetTrace.valid, false);
    assert.match(noTargetTrace.reason, /never entered/i);

    const nestedGoDir = await makeTempDir('spot-nested-go-');
    await fs.mkdir(path.join(nestedGoDir, 'cli', 'beacon', 'internal', 'learning'), { recursive: true });
    await fs.writeFile(path.join(nestedGoDir, 'cli', 'beacon', 'go.mod'), 'module github.com/acme/beacon\n\ngo 1.23\n');
    await fs.writeFile(path.join(nestedGoDir, 'cli', 'beacon', 'internal', 'learning', 'cand.go'), 'package learning\n');
    const nestedProject = {
      ...(await detectProject(nestedGoDir)),
      primaryLanguage: 'go' as const,
    };
    const nestedCmd = await buildProbeCommand(
      nestedGoDir,
      nestedProject,
      'cli/beacon/internal/learning/hunted_probe_test.go',
      { testName: 'TestHuntedProbe' },
    );
    assert.match(nestedCmd.command, /-C "cli\/beacon"/);
    assert.match(nestedCmd.command, /\.\/internal\/learning/);
  });

  it('accepts same-package Go probes and monorepo Python package imports without false mock_standin rejections', () => {
    const goSamePkg = assessProbeFailure({
      language: 'go',
      exitCode: 1,
      stdout: '--- FAIL: TestHuntedProbe (0.00s)\n    BUG: mismatch',
      stderr: '',
      probeFilePath: 'cli/beacon/internal/endpoint/lifecycle/spot_r1_probe_test.go',
      targetFile: 'cli/beacon/internal/endpoint/lifecycle/lifecycle.go',
      targetSymbol: 'Install',
      probeContent: [
        'package lifecycle',
        '',
        'import "testing"',
        '',
        'func TestHuntedProbe(t *testing.T) {',
        '  t.Fatalf("BUG: wrong result from Install()")',
        '}',
      ].join('\n'),
    });
    assert.equal(goSamePkg.valid, true);
    assert.equal(goSamePkg.category, 'genuine_failure');

    const pyMonorepo = assessProbeFailure({
      language: 'python',
      exitCode: 1,
      stdout: '',
      stderr: 'AssertionError: BUG: header mutated',
      probeFilePath: 'tests/test_spot_r1.py',
      targetFile: 'src/postgrest/src/postgrest/_async/request_builder.py',
      targetSymbol: 'AsyncRequestBuilder.select',
      probeContent: [
        'from postgrest import AsyncPostgrestClient',
        '',
        'def helper(x):',
        '    return x',
        '',
        'assert helper(1) == 2, "BUG: header mutated"',
      ].join('\n'),
    });
    assert.equal(pyMonorepo.valid, true);
    assert.equal(pyMonorepo.category, 'genuine_failure');

    assert.equal(
      extractGoProbeTestName('package p\nfunc TestHuntedProbe(t *testing.T) {}'),
      'TestHuntedProbe',
    );
    assert.equal(extractSymbolIdentifier('(*Installer).Install'), 'Install');
    assert.equal(extractSymbolIdentifier('AsyncRequestBuilder.select'), 'select');
  });
});
