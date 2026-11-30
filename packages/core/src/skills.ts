import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { parse } from 'yaml';
import { invariant } from './errors.js';
import { repositoryRoot, runGit } from './git.js';
import { GENERATED_SKILL_NAMES } from './agent-guidance.js';

const SOURCE_FILE = '.ws-skill-source.json';
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

interface SkillFile {
  path: string;
  content: Buffer;
  executable: boolean;
}

function pathParts(path: string) {
  const parts = path.split('/');
  invariant(parts.every((part) => part && part !== '.' && part !== '..'
    && part.toLowerCase() !== '.git' && !/[\\:\x00-\x1f]/.test(part)),
  `Invalid skill path: ${path}`);
  return parts;
}

function descriptor(files: SkillFile[]) {
  const body = files.find((file) => file.path === 'SKILL.md')?.content.toString('utf8');
  const frontmatter = body?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  invariant(frontmatter, 'SKILL.md must have YAML frontmatter');
  const { name, description } = parse(frontmatter[1]) ?? {};
  invariant(typeof name === 'string' && NAME.test(name), 'SKILL.md requires a lowercase skill name');
  invariant(typeof description === 'string' && description.trim(), 'SKILL.md requires a description');
  return { name, description };
}

function ensureDirectory(path: string) {
  mkdirSync(path, { recursive: true });
  const stat = lstatSync(path);
  invariant(stat.isDirectory() && !stat.isSymbolicLink(), `Expected a workspace directory: ${path}`);
}

function writePackage(root: string, files: SkillFile[]) {
  ensureDirectory(root);
  for (const file of files) {
    const destination = join(root, ...pathParts(file.path));
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, file.content, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
  }
}

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}

function assertMissing(path: string) {
  try {
    lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  invariant(false, `Destination already exists: ${path}`);
}

function publish(parent: string, name: string, prepare: (path: string) => void) {
  const destination = join(parent, name);
  assertMissing(destination);
  const staging = mkdtempSync(join(parent, '.ws-stage-'));
  try {
    const prepared = join(staging, 'package');
    prepare(prepared);
    assertMissing(destination);
    renameSync(prepared, destination);
    return destination;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Install the committed package at a Git revision, independent of working-tree edits. */
export async function installWorkspaceSkill(workspace, source: string, skillPath: string, ref = 'HEAD') {
  const cwd = await repositoryRoot(source);
  invariant(realpathSync(source) === realpathSync(cwd), `Skill source must be a Git checkout root: ${source}`);
  const prefix = skillPath === '.' ? '' : pathParts(skillPath).join('/') + '/';
  const revision = (await runGit(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd })).stdout.trim();
  const args = ['ls-tree', '-rz', '--full-tree', revision];
  if (prefix) args.push('--', `:(literal)${prefix}`);
  const entries: string[] = (await runGit(args, { cwd })).stdout.split('\0').filter(Boolean);
  const files: SkillFile[] = [];
  for (const entry of entries) {
    const separator = entry.indexOf('\t');
    const [mode, type, hash] = entry.slice(0, separator).split(' ');
    const path = entry.slice(separator + 1).slice(prefix.length);
    pathParts(path);
    invariant(path !== SOURCE_FILE, `Skill package uses the reserved file ${SOURCE_FILE}`);
    invariant(type === 'blob' && ['100644', '100755'].includes(mode), `Unsupported Git entry in skill package: ${path}`);
    const { stdout } = await runGit(['cat-file', 'blob', hash], { cwd, encoding: 'latin1' });
    files.push({ path, content: Buffer.from(stdout, 'latin1'), executable: mode === '100755' });
  }
  const { name, description } = descriptor(files);
  invariant(!GENERATED_SKILL_NAMES.includes(name), `Skill is managed by ws generate: ${name}`);
  const agents = join(workspace.root, '.agents');
  ensureDirectory(agents);
  const skills = join(agents, 'skills');
  ensureDirectory(skills);
  const provenance = {
    version: 1,
    repository: relative(workspace.root, cwd).split(sep).join('/') || '.',
    commit: revision,
    path: skillPath,
  };
  const path = publish(skills, name, (packagePath) => {
    writePackage(packagePath, files);
    writeJson(join(packagePath, SOURCE_FILE), provenance);
  });
  return { name, description, path, source: provenance };
}

function readPackage(root: string, directory = ''): SkillFile[] {
  const files: SkillFile[] = [];
  for (const name of readdirSync(join(root, directory)).sort()) {
    if (!directory && name === SOURCE_FILE) continue;
    const path = directory ? `${directory}/${name}` : name;
    const fullPath = join(root, ...pathParts(path));
    const stat = lstatSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...readPackage(root, path));
    } else {
      invariant(stat.isFile(), `Unsupported workspace skill entry: ${path}`);
      files.push({ path, content: readFileSync(fullPath), executable: Boolean(stat.mode & 0o111) });
    }
  }
  return files;
}

/** Preserve an exact package snapshot for user review and a later global install. */
export function proposeGlobalSkill(workspace, name: string, reason: string) {
  invariant(NAME.test(name), 'Invalid workspace skill name');
  invariant(reason?.trim(), 'A reason is required for a global skill proposal');
  const sourcePath = join('.agents', 'skills', name);
  let current = workspace.root;
  for (const part of sourcePath.split(sep)) {
    current = join(current, part);
    invariant(lstatSync(current, { throwIfNoEntry: false })?.isDirectory(), `Workspace skill directory is missing or linked: ${sourcePath}`);
  }
  const files = readPackage(current);
  invariant(descriptor(files).name === name, 'Skill name does not match its workspace directory');
  const digest = createHash('sha256');
  for (const file of files) {
    digest.update(JSON.stringify([file.path, file.executable, file.content.length]));
    digest.update(file.content);
  }
  const sourceFile = join(current, SOURCE_FILE);
  const sourceStat = lstatSync(sourceFile, { throwIfNoEntry: false });
  invariant(!sourceStat || sourceStat.isFile(), `Unsupported skill provenance entry: ${sourceFile}`);
  const proposal = {
    version: 1,
    status: 'proposed',
    target: 'global',
    name,
    reason: reason.trim(),
    workspace_id: workspace.config.id,
    source_path: sourcePath.split(sep).join('/'),
    source_sha256: digest.digest('hex'),
    installed_from: sourceStat ? JSON.parse(readFileSync(sourceFile, 'utf8')) : null,
    created_at: new Date().toISOString(),
  };
  ensureDirectory(workspace.workspaceDir);
  const proposals = join(workspace.workspaceDir, 'proposals');
  ensureDirectory(proposals);
  const parent = join(proposals, 'skills');
  ensureDirectory(parent);
  const path = publish(parent, `${name}-${randomUUID()}`, (proposalPath) => {
    writePackage(join(proposalPath, name), files);
    writeJson(join(proposalPath, 'proposal.json'), proposal);
  });
  return { path, ...proposal };
}
