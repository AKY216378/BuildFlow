import fs from 'node:fs';
import path from 'node:path';
import { MAX_ARTIFACTS_PER_TASK, TASK_KEY_REGEX, type Artifact, type ArtifactInfo } from '@buildflow/shared';

export class WorkspaceError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceError';
  }
}

export class ArtifactNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

const MAX_PATH_LENGTH = 200;
const MAX_TASK_BYTES = 1_000_000;
const RUN_ID_REGEX = /^[a-zA-Z0-9-]{1,64}$/;
// Characters/names that are invalid or dangerous on Windows, macOS or Linux file systems.
const INVALID_SEGMENT_CHARS = /[<>:"|?*\u0000-\u001f]/;
const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/**
 * Normalises an agent-supplied relative path and rejects anything that could escape the
 * task directory (absolute paths, drive letters, `..`, reserved device names).
 */
export function normalizeArtifactPath(input: string): string {
  const candidate = input.replace(/\\/g, '/').trim();
  if (candidate.length === 0) throw new WorkspaceError('Artifact path is empty');
  if (candidate.length > MAX_PATH_LENGTH) throw new WorkspaceError(`Artifact path too long: ${candidate.slice(0, 40)}…`);
  if (candidate.startsWith('/') || /^[a-zA-Z]:/.test(candidate)) {
    throw new WorkspaceError(`Artifact path must be relative: ${candidate}`);
  }
  const segments = candidate.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) throw new WorkspaceError(`Artifact path is empty: ${candidate}`);
  for (const segment of segments) {
    if (segment === '..') throw new WorkspaceError(`Artifact path may not contain "..": ${candidate}`);
    if (INVALID_SEGMENT_CHARS.test(segment)) throw new WorkspaceError(`Artifact path has invalid characters: ${candidate}`);
    if (RESERVED_NAMES.test(segment)) throw new WorkspaceError(`Artifact path uses a reserved name: ${candidate}`);
    if (/[. ]$/.test(segment)) throw new WorkspaceError(`Artifact path segment may not end with "." or space: ${candidate}`);
  }
  return segments.join('/');
}

/** Resolves `relative` under `base`, guaranteeing the result stays inside `base`. */
function resolveInside(base: string, relative: string): string {
  const resolvedBase = path.resolve(base);
  const full = path.resolve(resolvedBase, relative);
  if (full !== resolvedBase && !full.startsWith(resolvedBase + path.sep)) {
    throw new WorkspaceError(`Path escapes workspace: ${relative}`);
  }
  return full;
}

/**
 * Per-run file workspace: `<root>/<runId>/<taskKey>/<artifact path>`.
 * Each task owns its directory; re-running a task replaces it, which keeps retries idempotent.
 */
export class Workspace {
  constructor(readonly root: string) {
    fs.mkdirSync(root, { recursive: true });
  }

  runDir(runId: string): string {
    if (!RUN_ID_REGEX.test(runId)) throw new WorkspaceError(`Invalid run id: ${runId}`);
    return path.join(this.root, runId);
  }

  taskDir(runId: string, taskKey: string): string {
    if (!TASK_KEY_REGEX.test(taskKey)) throw new WorkspaceError(`Invalid task key: ${taskKey}`);
    return path.join(this.runDir(runId), taskKey);
  }

  /** Validates every artifact first, then atomically-enough replaces the task directory. */
  writeTaskArtifacts(runId: string, taskKey: string, artifacts: readonly Artifact[]): string[] {
    if (artifacts.length > MAX_ARTIFACTS_PER_TASK) {
      throw new WorkspaceError(`Too many artifacts (${artifacts.length} > ${MAX_ARTIFACTS_PER_TASK})`);
    }
    const files = new Map<string, string>();
    let totalBytes = 0;
    for (const artifact of artifacts) {
      const rel = normalizeArtifactPath(artifact.path);
      const key = rel.toLowerCase(); // case-insensitive file systems would silently merge these
      if ([...files.keys()].some((existing) => existing.toLowerCase() === key)) {
        throw new WorkspaceError(`Duplicate artifact path: ${rel}`);
      }
      totalBytes += Buffer.byteLength(artifact.content, 'utf8');
      files.set(rel, artifact.content);
    }
    if (totalBytes > MAX_TASK_BYTES) throw new WorkspaceError(`Artifacts exceed ${MAX_TASK_BYTES} bytes`);

    const dir = this.taskDir(runId, taskKey);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const written: string[] = [];
    for (const [rel, content] of files) {
      const full = resolveInside(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
      written.push(`${taskKey}/${rel}`);
    }
    return written;
  }

  /** Reads a run-relative artifact path such as `backend_development/src/server.ts`. */
  readArtifact(runId: string, runRelativePath: string): string {
    const rel = normalizeArtifactPath(runRelativePath);
    const full = resolveInside(this.runDir(runId), rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new ArtifactNotFoundError(`Artifact not found: ${rel}`);
    }
    return fs.readFileSync(full, 'utf8');
  }

  listArtifacts(runId: string): ArtifactInfo[] {
    const base = this.runDir(runId);
    if (!fs.existsSync(base)) return [];
    const result: ArtifactInfo[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const rel = path.relative(base, full).split(path.sep).join('/');
          result.push({ path: rel, taskKey: rel.split('/')[0]!, size: fs.statSync(full).size });
        }
      }
    };
    walk(base);
    return result.sort((a, b) => a.path.localeCompare(b.path));
  }
}
