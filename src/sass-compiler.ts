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
  nodeModulesPath: string;
  uswdsPath: string;
}

export function buildCompilerContext(options: SassCompilerOptions): SassCompilerContext {
  const entryDir = path.dirname(options.entryPoint);
  const srcRoot = findSrcRoot(options.entryPoint) || entryDir;
  const nodeModulesPath = options.workspaceRoot
    ? path.join(options.workspaceRoot, 'node_modules')
    : '';

  const includePaths = [
    entryDir,
    srcRoot,
    options.workspaceRoot || '',
    nodeModulesPath,
    path.dirname(options.uswdsPath),
    ...(options.includePaths || [])
  ].filter(Boolean);

  // Pre-scan node_modules for all packages with scss/sass directories
  if (nodeModulesPath && fs.existsSync(nodeModulesPath)) {
    const scannedPaths = scanNodeModulesForScssPaths(nodeModulesPath);
    includePaths.push(...scannedPaths);
  }

  return { includePaths, entryDir, srcRoot, nodeModulesPath, uswdsPath: options.uswdsPath };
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
            if (ctx.nodeModulesPath) {
              const resolved = resolveSassFile(path.join(ctx.nodeModulesPath, packagePath));
              if (resolved) return pathToFileURL(resolved);
              const result = resolvePackageImport(packagePath, ctx.nodeModulesPath);
              if (result) return pathToFileURL(result);
            }
            return null;
          }

          // Handle @/ alias
          if (url.startsWith('@/')) {
            const relativePath = url.slice(2);
            const resolved =
              resolveSassFile(path.join(ctx.srcRoot, relativePath)) ||
              (ctx.nodeModulesPath
                ? resolveSassFile(path.join(path.dirname(ctx.nodeModulesPath), relativePath))
                : null);
            return resolved ? pathToFileURL(resolved) : null;
          }

          // Handle USWDS internal imports (uswds-core, uswds-utilities, etc.)
          if (!url.startsWith('.') && !url.startsWith('/')) {
            const uswdsPkgPath = path.join(ctx.uswdsPath, 'packages');
            const resolved = resolveSassFile(path.join(uswdsPkgPath, url));
            if (resolved) return pathToFileURL(resolved);

            if (ctx.nodeModulesPath) {
              const result = resolvePackageImport(url, ctx.nodeModulesPath);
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
  const candidates = [
    basePath,
    `${basePath}.scss`,
    `${basePath}.sass`,
    `${basePath}.css`
  ];

  const dir = path.dirname(basePath);
  const base = path.basename(basePath);
  const partials = [
    path.join(dir, `_${base}.scss`),
    path.join(dir, `_${base}.sass`),
    path.join(dir, `_${base}.css`)
  ];

  for (const candidate of [...candidates, ...partials]) {
    if (fs.existsSync(candidate)) return candidate;
  }

  return null;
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

  const addScssPathsRecursively = (dir: string, depth: number) => {
    if (depth > 3) return;
    scssPaths.push(dir);
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.')) {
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
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('@')) {
        const scopeDir = path.join(nodeModulesPath, entry.name);
        try {
          const scopedPackages = fs.readdirSync(scopeDir, { withFileTypes: true });
          for (const pkg of scopedPackages) {
            if (!pkg.isDirectory()) continue;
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
