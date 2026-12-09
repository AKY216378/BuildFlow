import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeArtifactPath, Workspace, WorkspaceError } from '../workspace/workspace';
import { makeTempDir } from './helpers';

describe('normalizeArtifactPath', () => {
  it('normalises separators and dot segments', () => {
    expect(normalizeArtifactPath('src\\routes\\a.ts')).toBe('src/routes/a.ts');
    expect(normalizeArtifactPath('./src//a.ts')).toBe('src/a.ts');
  });

  it.each([
    ['', 'empty'],
    ['../secret', 'parent traversal'],
    ['src/../../x', 'nested traversal'],
    ['/etc/passwd', 'posix absolute'],
    ['C:\\Windows\\x', 'drive letter'],
    ['c:x', 'drive-relative'],
    ['a/con.txt', 'reserved device name'],
    ['a/b<c>.ts', 'invalid characters'],
    ['folder./x', 'trailing dot'],
    ['x'.repeat(201), 'too long'],
  ])('rejects %j (%s)', (input) => {
    expect(() => normalizeArtifactPath(input)).toThrow(WorkspaceError);
  });
});

describe('Workspace', () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runId = '0f8fad5b-d9cb-469f-a165-70867728950e';

  it('writes, lists and reads task artifacts', () => {
    dir = makeTempDir();
    const ws = new Workspace(dir);
    const paths = ws.writeTaskArtifacts(runId, 'backend_dev', [
      { path: 'src/server.ts', content: 'export {}' },
      { path: 'README.md', content: '# hi' },
    ]);
    expect(paths).toEqual(['backend_dev/src/server.ts', 'backend_dev/README.md']);
    expect(ws.listArtifacts(runId).map((a) => a.path)).toEqual(['backend_dev/README.md', 'backend_dev/src/server.ts']);
    expect(ws.readArtifact(runId, 'backend_dev/src/server.ts')).toBe('export {}');
  });

  it('replaces a task directory on rewrite (idempotent retries)', () => {
    dir = makeTempDir();
    const ws = new Workspace(dir);
    ws.writeTaskArtifacts(runId, 'task_a', [{ path: 'old.txt', content: 'old' }]);
    ws.writeTaskArtifacts(runId, 'task_a', [{ path: 'new.txt', content: 'new' }]);
    expect(ws.listArtifacts(runId).map((a) => a.path)).toEqual(['task_a/new.txt']);
  });

  it('validates every artifact before touching the disk', () => {
    dir = makeTempDir();
    const ws = new Workspace(dir);
    ws.writeTaskArtifacts(runId, 'task_a', [{ path: 'keep.txt', content: 'keep' }]);
    expect(() =>
      ws.writeTaskArtifacts(runId, 'task_a', [
        { path: 'fine.txt', content: 'x' },
        { path: '../escape.txt', content: 'x' },
      ]),
    ).toThrow(WorkspaceError);
    expect(ws.readArtifact(runId, 'task_a/keep.txt')).toBe('keep');
    expect(fs.existsSync(path.join(dir, runId, 'escape.txt'))).toBe(false);
  });

  it('rejects duplicate paths (case-insensitive) and oversized output', () => {
    dir = makeTempDir();
    const ws = new Workspace(dir);
    expect(() =>
      ws.writeTaskArtifacts(runId, 'task_a', [
        { path: 'A.md', content: '' },
        { path: 'a.md', content: '' },
      ]),
    ).toThrow(/Duplicate/);
    expect(() => ws.writeTaskArtifacts(runId, 'task_a', [{ path: 'big.txt', content: 'x'.repeat(1_000_001) }])).toThrow(/exceed/);
  });

  it('refuses reads outside the run directory and invalid ids', () => {
    dir = makeTempDir();
    const ws = new Workspace(dir);
    expect(() => ws.readArtifact(runId, '../other/file')).toThrow(WorkspaceError);
    expect(() => ws.readArtifact('../evil', 'x')).toThrow(WorkspaceError);
    expect(() => ws.taskDir(runId, '../x')).toThrow(WorkspaceError);
    expect(() => ws.readArtifact(runId, 'missing/file.txt')).toThrow(/not found/);
  });
});
