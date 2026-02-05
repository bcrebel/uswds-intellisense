import * as fs from 'fs';
import * as path from 'path';
import postcss from 'postcss';
import sass from 'sass';
import { pathToFileURL } from 'url';

export interface ClassInfo {
  css: string;
  source: 'sass' | 'css';
}

export interface ExtractClassesOptions {
  entryPoint?: string | null;
  uswdsPath: string;
  includePaths?: string[];
  workspaceRoot?: string | null;
}

export function extractClasses(options: ExtractClassesOptions): Map<string, ClassInfo> {
  const classMap = new Map<string, ClassInfo>();

  const compiled = compileCSS(options);
  if (!compiled) return classMap;

  const root = postcss.parse(compiled.css);
  root.walkRules(rule => {
    if (!rule.selector) return;
    const classNames = extractClassNames(rule.selector);
    if (classNames.length === 0) return;

    const decls = rule.nodes
      ?.filter(node => node.type === 'decl')
      .map(node => {
        const decl = node as postcss.Declaration;
        return `${decl.prop}: ${decl.value};`;
      }) || [];

    if (decls.length === 0) return;
    const css = decls.join(' ');

    for (const className of classNames) {
      if (!classMap.has(className)) {
        classMap.set(className, {
          css,
          source: compiled.source
        });
      }
    }
  });

  return classMap;
}

function compileCSS(
  options: ExtractClassesOptions
): { css: string; source: ClassInfo['source'] } | null {
  if (options.entryPoint && fs.existsSync(options.entryPoint)) {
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

    // Auto-detect and default undefined variables
    const undefinedVars = new Set<string>();
    let maxRetries = 10;
    const entryContent = fs.readFileSync(options.entryPoint, 'utf-8');
    let lastError = '';
    
    while (maxRetries-- > 0) {
      try {
        const varDefaults = Array.from(undefinedVars)
          .map(v => `$${v}: '' !default;`)
          .join('\n');
        
        const result = sass.compileString(
          `${varDefaults}\n${entryContent}`,
          {
          loadPaths: includePaths,
          quietDeps: true,
          url: pathToFileURL(options.entryPoint),
          importers: [
            {
              findFileUrl(url: string) {
                // Handle ~ prefix (webpack/node-sass convention for node_modules)
                if (url.startsWith('~')) {
                  const packagePath = url.slice(1); // Remove ~
                  if (nodeModulesPath) {
                    const resolved = resolveSassFile(path.join(nodeModulesPath, packagePath));
                    if (resolved) return pathToFileURL(resolved);
                    
                    // Also try resolving as package import
                    const result = resolvePackageImport(packagePath, nodeModulesPath);
                    if (result) return pathToFileURL(result);
                  }
                  return null;
                }
                
                // Handle @/ alias
                if (url.startsWith('@/')) {
                  const relativePath = url.slice(2);
                  const resolved =
                    resolveSassFile(path.join(srcRoot, relativePath)) ||
                    (options.workspaceRoot
                      ? resolveSassFile(path.join(options.workspaceRoot, relativePath))
                      : null);
                  return resolved ? pathToFileURL(resolved) : null;
                }
                
                // Handle USWDS internal imports (uswds-core, uswds-utilities, etc.)
                if (!url.startsWith('.') && !url.startsWith('/')) {
                  const uswdsPkgPath = path.join(options.uswdsPath, 'packages');
                  const resolved = resolveSassFile(path.join(uswdsPkgPath, url));
                  if (resolved) return pathToFileURL(resolved);
                  
                  // Try to resolve as npm package dynamically
                  if (nodeModulesPath) {
                    const result = resolvePackageImport(url, nodeModulesPath);
                    if (result) {
                      return pathToFileURL(result);
                    }
                  }
                }
                
                return null;
              }
            }
          ]
        });
        return { css: result.css, source: 'sass' };
      } catch (err) {
        const errStr = String(err);
        lastError = errStr;
        
        // Look for "Undefined variable" followed by caret line indicating position
        const lines = errStr.split('\n');
        let foundVar = false;
        
        for (let i = 0; i < lines.length; i++) {
          if (/Undefined variable/i.test(lines[i])) {
            // Find the line with code (contains │)
            for (let j = i + 1; j < Math.min(i + 10, lines.length); j++) {
              const codeLine = lines[j];
              const caretLine = lines[j + 1];
              
              if (codeLine && caretLine && codeLine.includes('│') && caretLine.includes('^')) {
                // Extract the column position from the caret line
                const caretStart = caretLine.indexOf('^');
                const codeContent = codeLine.substring(codeLine.indexOf('│') + 1);
                
                // Find the variable at or near the caret position
                const varMatches = [...codeContent.matchAll(/\$([a-zA-Z0-9_-]+)/g)];
                for (const match of varMatches) {
                  const varStart = match.index || 0;
                  const varEnd = varStart + match[0].length;
                  // Check if this variable is under the carets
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
        
        if (foundVar) {
          continue;
        }
        
        throw new Error(`Sass compile failed: ${errStr}`);
      }
    }
    
    throw new Error(
      `Sass compile failed: too many undefined variables. Last error: ${lastError.slice(0, 500)}`
    );
  }

  const compiledCSSPath = path.join(options.uswdsPath, 'dist', 'css', 'uswds.css');
  if (fs.existsSync(compiledCSSPath)) {
    return { css: fs.readFileSync(compiledCSSPath, 'utf-8'), source: 'css' };
  }

  return null;
}

function extractClassNames(selector: string): string[] {
  const classNames: string[] = [];
  const regex = /\.([a-zA-Z0-9_-]+)/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(selector)) !== null) {
    classNames.push(match[1]);
  }

  return classNames;
}

function findSrcRoot(entryPath: string): string | null {
  const parts = entryPath.split(path.sep);
  const idx = parts.lastIndexOf('src');
  if (idx === -1) return null;
  return parts.slice(0, idx + 1).join(path.sep);
}

function resolveSassFile(basePath: string): string | null {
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

function resolvePackageImport(url: string, nodeModulesPath: string): string | null {
  // Extract package name and path
  // Examples: "@scope/package/path/to/file" or "package/path/to/file"
  const parts = url.split('/');
  let packageName = '';
  let filePath = '';
  
  if (url.startsWith('@')) {
    // Scoped package: @scope/package
    packageName = `${parts[0]}/${parts[1]}`;
    filePath = parts.slice(2).join('/');
  } else {
    // Regular package
    packageName = parts[0];
    filePath = parts.slice(1).join('/');
  }
  
  const packageDir = path.join(nodeModulesPath, packageName);
  if (!fs.existsSync(packageDir)) return null;
  
  // Try common scss/sass directories in the package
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

function scanNodeModulesForScssPaths(nodeModulesPath: string): string[] {
  const scssPaths: string[] = [];
  const sassDirectories = ['scss', 'sass', 'styles'];
  
  const addScssPathsRecursively = (dir: string, depth: number) => {
    if (depth > 3) return; // Limit depth to avoid performance issues
    scssPaths.push(dir);
    
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('_') && !entry.name.startsWith('.')) {
          addScssPathsRecursively(path.join(dir, entry.name), depth + 1);
        }
      }
    } catch {
      // Skip if can't read directory
    }
  };
  
  try {
    const entries = fs.readdirSync(nodeModulesPath, { withFileTypes: true });
    
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      
      // Handle scoped packages (@scope/package)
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
        } catch {
          // Skip if can't read scope directory
        }
      } else {
        // Regular package
        const pkgDir = path.join(nodeModulesPath, entry.name);
        for (const sassDir of sassDirectories) {
          const scssPath = path.join(pkgDir, sassDir);
          if (fs.existsSync(scssPath)) {
            addScssPathsRecursively(scssPath, 0);
          }
        }
      }
    }
  } catch {
    // Skip if can't read node_modules
  }
  
  return scssPaths;
}

function findPackageScssDir(resolvedFilePath: string): string | null {
  // Extract the scss base directory from a resolved file path
  // Example: /path/node_modules/@scope/package/scss/subdir/file.scss
  //       -> /path/node_modules/@scope/package/scss
  
  const parts = resolvedFilePath.split(path.sep);
  const nodeModulesIdx = parts.lastIndexOf('node_modules');
  if (nodeModulesIdx === -1) return null;
  
  // Common scss directory names
  const scssDirNames = ['scss', 'sass', 'styles'];
  
  for (let i = nodeModulesIdx + 1; i < parts.length; i++) {
    if (scssDirNames.includes(parts[i])) {
      return parts.slice(0, i + 1).join(path.sep);
    }
  }
  
  return null;
}
