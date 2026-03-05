import * as fs from 'fs';
import * as path from 'path';
import postcss from 'postcss';

export interface TokenInfo {
  name: string;
  value: string;
  color?: string | null;
}

export interface TokenExtractionResult {
  tokens: Map<string, TokenInfo>;
  varsFound: number;
  error?: string;
  filesScanned: string[];
}

/**
 * Find $theme-* variable names from the entry point and its local @use/@forward targets.
 * Returns variable names WITHOUT the $ prefix.
 */
export function findThemeVariables(entryPoint: string): { vars: string[]; scanned: string[] } {
  const vars = new Set<string>();
  const visited = new Set<string>();

  function scan(filePath: string, depth: number) {
    if (depth > 5 || visited.has(filePath)) return;
    visited.add(filePath);

    let content = '';
    try {
      content = fs.readFileSync(filePath, 'utf-8');
    } catch {
      return;
    }

    // Find $theme-* variable references (assignments or uses)
    const varRegex = /\$theme-[a-zA-Z0-9_-]+/g;
    let match: RegExpExecArray | null;
    while ((match = varRegex.exec(content)) !== null) {
      vars.add(match[0].slice(1)); // Remove $ prefix
    }

    // Follow local @use and @forward references to find theme files
    const useRegex = /@(?:use|forward)\s+["']([^"']+)["']/g;
    while ((match = useRegex.exec(content)) !== null) {
      const importPath = match[1];
      if (importPath.startsWith('.') || importPath.startsWith('/')) {
        const dir = path.dirname(filePath);
        const resolved = resolveLocalSassFile(dir, importPath);
        if (resolved) {
          scan(resolved, depth + 1);
        }
      }
    }
  }

  scan(entryPoint, 0);
  return { vars: Array.from(vars), scanned: Array.from(visited) };
}

/**
 * Build a Sass probe snippet that outputs each variable as a CSS custom property.
 * Uses inspect() to safely convert any Sass value (colors, maps, lists, etc.)
 * into a string representation that won't break CSS interpolation.
 * This is appended to the entry content BEFORE compilation so everything
 * resolves in a single pass alongside class extraction.
 */
export function buildTokenProbe(themeVars: string[]): string {
  if (themeVars.length === 0) return '';

  const probeDecls = themeVars
    .map((v, i) => `  --token-${i}: #{inspect($${v})};`)
    .join('\n');

  return `\n.uswds-token-probe {\n${probeDecls}\n}\n`;
}

/**
 * Parse compiled CSS to extract resolved token values from the probe rule.
 */
export function parseTokenProbe(css: string, themeVars: string[]): TokenExtractionResult {
  const result: TokenExtractionResult = {
    tokens: new Map(),
    varsFound: themeVars.length,
    filesScanned: []
  };

  if (themeVars.length === 0) return result;

  try {
    const root = postcss.parse(css);
    root.walkRules('.uswds-token-probe', rule => {
      rule.walkDecls(decl => {
        const match = decl.prop.match(/^--token-(\d+)$/);
        if (!match) return;
        const idx = parseInt(match[1], 10);
        const varName = themeVars[idx];
        if (!varName) return;

        const value = decl.value.trim();
        const color = extractColorFromValue(value);

        result.tokens.set(varName, {
          name: varName,
          value,
          color
        });
      });
    });
  } catch (err) {
    result.error = `Token probe parse failed: ${String(err).slice(0, 300)}`;
  }

  return result;
}

function resolveLocalSassFile(dir: string, importPath: string): string | null {
  const base = path.join(dir, importPath);
  const candidates = [
    base,
    `${base}.scss`,
    `${base}.sass`,
    path.join(path.dirname(base), `_${path.basename(base)}.scss`),
    path.join(path.dirname(base), `_${path.basename(base)}.sass`)
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  return null;
}

function extractColorFromValue(value: string): string | null {
  const hexMatch = value.match(/#(?:[0-9a-fA-F]{3,4}){1,2}\b/);
  if (hexMatch) return hexMatch[0];

  const funcMatch = value.match(/(rgba?|hsla?)\([^)]+\)/);
  if (funcMatch) return funcMatch[0];

  return null;
}
