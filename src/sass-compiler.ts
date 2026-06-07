import * as fs from 'fs';
import * as path from 'path';
import sass from 'sass';
import { pathToFileURL } from 'url';

export interface SassCompilerOptions {
  entryPoint: string;
  uswdsPath: string;
  workspaceRoot?: string | null;
  includePaths?: string[];
}

export interface SassCompilerContext {
  includePaths: string[];
  entryDir: string;
  srcRoot: string;
  nodeModulesPaths: string[];
  uswdsPath: string;
}

export function buildCompilerContext(options: SassCompilerOptions): SassCompilerContext {
  const entryDir = path.dirname(options.entryPoint);
  const srcRoot = findSrcRoot(options.entryPoint) || entryDir;
  const nodeModulesPaths = collectNodeModulesPaths(entryDir, options.workspaceRoot);

  const includePaths = [
    entryDir,
    srcRoot,
    options.workspaceRoot || '',
    ...nodeModulesPaths,
    path.dirname(options.uswdsPath),
    ...(options.includePaths || [])
  ].filter(Boolean);

  // Pre-scan every node_modules in the entry's ancestor chain
  for (const nm of nodeModulesPaths) {
    if (fs.existsSync(nm)) {
      includePaths.push(...scanNodeModulesForScssPaths(nm));
    }
  }

  return { includePaths, entryDir, srcRoot, nodeModulesPaths, uswdsPath: options.uswdsPath };
}

/**
 * Walk from `entryDir` up to (and including) `workspaceRoot`, collecting every
 * `node_modules` directory along the way. Returns nearest-first so workspace-local
 * packages win over hoisted root packages.
 */
export function collectNodeModulesPaths(
  entryDir: string,
  workspaceRoot?: string | null
): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  const root = workspaceRoot ? path.resolve(workspaceRoot) : null;

  let current = path.resolve(entryDir);
  // Hard ceiling to avoid runaway loops when workspaceRoot isn't an ancestor
  for (let i = 0; i < 20; i++) {
    const candidate = path.join(current, 'node_modules');
    if (!seen.has(candidate)) {
      seen.add(candidate);
      paths.push(candidate);
    }
    if (root && current === root) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
    if (!root && paths.length >= 6) break;
  }

  if (root) {
    const rootNm = path.join(root, 'node_modules');
    if (!seen.has(rootNm)) paths.push(rootNm);
  }

  return paths;
}

export function makeSassOptions(
  ctx: SassCompilerContext,
  entryUrl?: string
): sass.StringOptions<'sync'> {
  return {
    loadPaths: ctx.includePaths,
    quietDeps: true,
    url: entryUrl ? pathToFileURL(entryUrl) : undefined,
    importers: [
      {
        findFileUrl(url: string) {
          // Handle ~ prefix (webpack/node-sass convention for node_modules)
          if (url.startsWith('~')) {
            const packagePath = url.slice(1);
            for (const nm of ctx.nodeModulesPaths) {
              const resolved = resolveSassFile(path.join(nm, packagePath));
              if (resolved) return pathToFileURL(resolved);
              const result = resolvePackageImport(packagePath, nm);
              if (result) return pathToFileURL(result);
            }
            return null;
          }

          // Handle @/ alias
          if (url.startsWith('@/')) {
            const relativePath = url.slice(2);
            const resolved = resolveSassFile(path.join(ctx.srcRoot, relativePath));
            if (resolved) return pathToFileURL(resolved);
            for (const nm of ctx.nodeModulesPaths) {
              const fallback = resolveSassFile(path.join(path.dirname(nm), relativePath));
              if (fallback) return pathToFileURL(fallback);
            }
            return null;
          }

          // Handle USWDS internal imports (uswds-core, uswds-utilities, etc.)
          if (!url.startsWith('.') && !url.startsWith('/')) {
            const uswdsSassRoots = [
              path.join(ctx.uswdsPath, 'packages'),
              path.join(ctx.uswdsPath, 'src', 'stylesheets', 'packages'),
              path.join(ctx.uswdsPath, 'dist', 'scss', 'packages'),
              path.join(ctx.uswdsPath, 'src', 'stylesheets'),
              path.join(ctx.uswdsPath, 'dist', 'scss')
            ];

            for (const sassRoot of uswdsSassRoots) {
              const resolved = resolveSassFile(path.join(sassRoot, url));
              if (resolved) return pathToFileURL(resolved);
            }

            for (const nm of ctx.nodeModulesPaths) {
              const result = resolvePackageImport(url, nm);
              if (result) return pathToFileURL(result);
            }
          }

          return null;
        }
      }
    ]
  };
}

/**
 * Compile a Sass string with auto-retrying on undefined variables.
 */
export function compileSassString(
  source: string,
  ctx: SassCompilerContext,
  entryUrl?: string
): string {
  const undefinedVars = new Set<string>();
  let maxRetries = 10;
  let lastError = '';

  while (maxRetries-- > 0) {
    try {
      const varDefaults = Array.from(undefinedVars)
        .map(v => `$${v}: '' !default;`)
        .join('\n');

      const opts = makeSassOptions(ctx, entryUrl);
      const result = sass.compileString(`${varDefaults}\n${source}`, opts);
      return result.css;
    } catch (err) {
      const errStr = String(err);
      lastError = errStr;

      const lines = errStr.split('\n');
      let foundVar = false;

      for (let i = 0; i < lines.length; i++) {
        if (/Undefined variable/i.test(lines[i])) {
          for (let j = i + 1; j < Math.min(i + 10, lines.length); j++) {
            const codeLine = lines[j];
            const caretLine = lines[j + 1];

            if (codeLine && caretLine && codeLine.includes('│') && caretLine.includes('^')) {
              const caretStart = caretLine.indexOf('^');
              const codeContent = codeLine.substring(codeLine.indexOf('│') + 1);

              const varMatches = [...codeContent.matchAll(/\$([a-zA-Z0-9_-]+)/g)];
              for (const match of varMatches) {
                const varStart = match.index || 0;
                const varEnd = varStart + match[0].length;
                if (varStart <= caretStart && varEnd >= caretStart) {
                  const varName = match[1];
                  if (!undefinedVars.has(varName)) {
                    undefinedVars.add(varName);
                    foundVar = true;
                    break;
                  }
                }
              }
              if (foundVar) break;
            }
          }
          if (foundVar) break;
        }
      }

      if (foundVar) continue;
      throw new Error(`Sass compile failed: ${errStr}`);
    }
  }

  throw new Error(`Sass compile failed: too many undefined variables. Last error: ${lastError.slice(0, 500)}`);
}

// --- Shared utilities ---

export function findSrcRoot(entryPath: string): string | null {
  const parts = entryPath.split(path.sep);
  const idx = parts.lastIndexOf('src');
  if (idx === -1) return null;
  return parts.slice(0, idx + 1).join(path.sep);
}

export function resolveSassFile(basePath: string): string | null {
  const dir = path.dirname(basePath);
  const base = path.basename(basePath);

  // File candidates: only accept if it's an actual file (not a directory).
  const fileCandidates = [
    basePath,
    `${basePath}.scss`,
    `${basePath}.sass`,
    `${basePath}.css`,
    path.join(dir, `_${base}.scss`),
    path.join(dir, `_${base}.sass`),
    path.join(dir, `_${base}.css`)
  ];

  for (const candidate of fileCandidates) {
    if (isFile(candidate)) return candidate;
  }

  // Directory candidate: Sass resolves bare directory imports via _index/index.
  if (isDirectory(basePath)) {
    const indexCandidates = [
      path.join(basePath, '_index.scss'),
      path.join(basePath, '_index.sass'),
      path.join(basePath, 'index.scss'),
      path.join(basePath, 'index.sass')
    ];
    for (const candidate of indexCandidates) {
      if (isFile(candidate)) return candidate;
    }
  }

  return null;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function resolvePackageImport(url: string, nodeModulesPath: string): string | null {
  const parts = url.split('/');
  let packageName = '';
  let filePath = '';

  if (url.startsWith('@')) {
    packageName = `${parts[0]}/${parts[1]}`;
    filePath = parts.slice(2).join('/');
  } else {
    packageName = parts[0];
    filePath = parts.slice(1).join('/');
  }

  const packageDir = path.join(nodeModulesPath, packageName);
  if (!fs.existsSync(packageDir)) return null;

  const sassDirectories = ['scss', 'sass', 'styles', 'src/scss', 'src/sass', 'lib/scss', 'lib/sass', ''];

  for (const sassDir of sassDirectories) {
    const fullPath = sassDir
      ? path.join(packageDir, sassDir, filePath)
      : path.join(packageDir, filePath);
    const resolved = resolveSassFile(fullPath);
    if (resolved) return resolved;
  }

  return null;
}

export function scanNodeModulesForScssPaths(nodeModulesPath: string): string[] {
  const scssPaths: string[] = [];
  const sassDirectories = ['scss', 'sass', 'styles'];

  // `entry.isDirectory()` returns false for symlinks. In pnpm / Nx / npm workspaces,
  // most packages under `node_modules/` (and inside scoped folders) are symlinks
  // into the pnpm store or the workspace tree, so we must follow them.
  const isDirOrSymlinkedDir = (parent: string, entry: fs.Dirent): boolean => {
    if (entry.isDirectory()) return true;
    if (!entry.isSymbolicLink()) return false;
    try {
      return fs.statSync(path.join(parent, entry.name)).isDirectory();
    } catch {
      return false;
    }
  };

  const addScssPathsRecursively = (dir: string, depth: number) => {
    if (depth > 3) return;
    scssPaths.push(dir);
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
        if (isDirOrSymlinkedDir(dir, entry)) {
          addScssPathsRecursively(path.join(dir, entry.name), depth + 1);
        }
      }
    } catch {
      // skip
    }
  };

  try {
    const entries = fs.readdirSync(nodeModulesPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!isDirOrSymlinkedDir(nodeModulesPath, entry)) continue;
      if (entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('@')) {
        const scopeDir = path.join(nodeModulesPath, entry.name);
        try {
          const scopedPackages = fs.readdirSync(scopeDir, { withFileTypes: true });
          for (const pkg of scopedPackages) {
            if (!isDirOrSymlinkedDir(scopeDir, pkg)) continue;
            const pkgDir = path.join(scopeDir, pkg.name);
            for (const sassDir of sassDirectories) {
              const scssPath = path.join(pkgDir, sassDir);
              if (fs.existsSync(scssPath)) {
                addScssPathsRecursively(scssPath, 0);
              }
            }
          }
        } catch { /* skip */ }
      } else {
        const pkgDir = path.join(nodeModulesPath, entry.name);
        for (const sassDir of sassDirectories) {
          const scssPath = path.join(pkgDir, sassDir);
          if (fs.existsSync(scssPath)) {
            addScssPathsRecursively(scssPath, 0);
          }
        }
      }
    }
  } catch { /* skip */ }

  return scssPaths;
}
