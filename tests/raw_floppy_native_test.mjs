import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const compilerCandidates = process.env.CXX
  ? [process.env.CXX]
  : ['c++', 'clang++', 'g++'];

function findCompiler() {
  for (const compiler of compilerCandidates) {
    const probe = spawnSync(compiler, ['--version'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return compiler;
  }
  assert.fail('C++ compiler required for test:raw-floppy (tried CXX, c++, clang++, g++)');
}

test('raw floppy sectors, geometry, and state loading follow the mounted disk', async () => {
  const compiler = findCompiler();
  const workDir = await mkdtemp(join(tmpdir(), 'xmil-raw-floppy-'));
  const executable = join(workDir, 'raw-floppy-test');
  try {
    // platform/windows_compat.h は emscripten.h を読む (emscripten_get_now だけ使う)
    await writeFile(join(workDir, 'emscripten.h'),
      '#pragma once\nstatic inline double emscripten_get_now(void) { return 0.0; }\n');
    const compile = spawnSync(compiler, [
      '-std=c++17',
      '-O1',
      '-g',
      '-fsanitize=address',
      '-fno-omit-frame-pointer',
      '-DT_TUNE=1',
      '-DEMSCRIPTEN_BUILD=1',
      '-Wno-narrowing',
      `-I${workDir}`,
      '-Iplatform/dummy_includes',
      '-Iplatform',
      '-Isrc',
      '-Isrc/Z80R',
      '-include',
      'platform/windows_compat.h',
      'tests/raw_floppy_test.cpp',
      'src/FDD_2D.CPP',
      'src/FDD_D88.CPP',
      'src/X1_fdc.cpp',
      '-o',
      executable,
    ], { encoding: 'utf8' });
    assert.equal(compile.status, 0, `native raw floppy compilation failed\n${compile.stdout}${compile.stderr}`);

    const run = spawnSync(executable, [], {
      encoding: 'utf8',
      env: { ...process.env, ASAN_OPTIONS: 'detect_leaks=0' },
    });
    assert.equal(run.status, 0, `native raw floppy test failed\n${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /raw floppy tests passed/);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
