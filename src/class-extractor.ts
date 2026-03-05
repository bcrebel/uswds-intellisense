import * as fs from 'fs';
import * as path from 'path';
import postcss from 'postcss';
import { buildCompilerContext, compileSassString, SassCompilerOptions } from './sass-compiler';
import { findThemeVariables, buildTokenProbe, parseTokenProbe, TokenInfo, TokenExtractionResult } from './token-extractor';

export interface ClassInfo {
  css: string;
  source: 'sass' | 'css';
  color?: string | null;
}

export interface ExtractClassesOptions {
  entryPoint?: string | null;
  uswdsPath: string;
  includePaths?: string[];
  workspaceRoot?: string | null;
}

export interface ExtractionResult {
  classes: Map<string, ClassInfo>;
  tokenResult: TokenExtractionResult;
}

/**
 * Extract classes AND token values in a single Sass compilation pass.
 */
export function extractAll(options: ExtractClassesOptions): ExtractionResult {
  const classes = new Map<string, ClassInfo>();
  const emptyTokenResult: TokenExtractionResult = {
    tokens: new Map(),
    varsFound: 0,
    filesScanned: []
  };

  if (!options.entryPoint || !fs.existsSync(options.entryPoint)) {
    // Fallback: try compiled CSS (no token resolution possible)
    const compiledCSSPath = path.join(options.uswdsPath, 'dist', 'css', 'uswds.css');
    if (fs.existsSync(compiledCSSPath)) {
      const css = fs.readFileSync(compiledCSSPath, 'utf-8');
      parseClassesFromCSS(css, 'css', classes);
    }
    return { classes, tokenResult: { ...emptyTokenResult, error: 'No entry point for token resolution' } };
  }

  const ctx = buildCompilerContext({
    entryPoint: options.entryPoint,
    uswdsPath: options.uswdsPath,
    includePaths: options.includePaths,
    workspaceRoot: options.workspaceRoot
  });

  const entryContent = fs.readFileSync(options.entryPoint, 'utf-8');

  // Find theme variables and build the probe snippet
  const { vars: themeVars, scanned } = findThemeVariables(options.entryPoint);
  const tokenProbe = buildTokenProbe(themeVars);

  // Compile entry + token probe in a single pass
  const sourceWithProbe = `${entryContent}${tokenProbe}`;

  let css: string;
  try {
    css = compileSassString(sourceWithProbe, ctx, options.entryPoint);
  } catch (err) {
    // If the combined compilation fails, try without the probe
    // (token probe variables might not be in scope)
    try {
      css = compileSassString(entryContent, ctx, options.entryPoint);
      parseClassesFromCSS(css, 'sass', classes);
      return {
        classes,
        tokenResult: {
          ...emptyTokenResult,
          varsFound: themeVars.length,
          filesScanned: scanned,
          error: `Token probe failed (classes still extracted): ${String(err).slice(0, 300)}`
        }
      };
    } catch (innerErr) {
      throw new Error(String(innerErr));
    }
  }

  // Parse both classes and tokens from the same compiled CSS
  parseClassesFromCSS(css, 'sass', classes);

  const tokenResult = parseTokenProbe(css, themeVars);
  tokenResult.filesScanned = scanned;

  return { classes, tokenResult };
}

/** Legacy standalone class extraction (for backward compat) */
export function extractClasses(options: ExtractClassesOptions): Map<string, ClassInfo> {
  return extractAll(options).classes;
}

function parseClassesFromCSS(
  css: string,
  source: ClassInfo['source'],
  classMap: Map<string, ClassInfo>
) {
  const root = postcss.parse(css);
  root.walkRules(rule => {
    if (!rule.selector) return;

    // Skip our token probe rule
    if (rule.selector === '.uswds-token-probe') return;

    const classNames = extractClassNames(rule.selector);
    if (classNames.length === 0) return;

    const declNodes = (rule.nodes || []).filter(
      node => node.type === 'decl'
    ) as postcss.Declaration[];

    if (declNodes.length === 0) return;

    const decls = declNodes.map(d => `${d.prop}: ${d.value};`);
    const cssText = decls.join(' ');
    const color = extractColorValue(declNodes);

    for (const className of classNames) {
      if (!classMap.has(className)) {
        classMap.set(className, { css: cssText, source, color });
      }
    }
  });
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

const COLOR_PROPERTIES = new Set([
  'color',
  'background-color',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
  'text-decoration-color',
  'fill',
  'stroke',
  'background'
]);

function extractColorValue(decls: postcss.Declaration[]): string | null {
  for (const decl of decls) {
    if (!COLOR_PROPERTIES.has(decl.prop)) continue;

    const value = decl.value;

    const hexMatch = value.match(/#(?:[0-9a-fA-F]{3,4}){1,2}\b/);
    if (hexMatch) return hexMatch[0];

    const funcMatch = value.match(/(rgba?|hsla?)\([^)]+\)/);
    if (funcMatch) return funcMatch[0];

    const namedColors = [
      'transparent', 'white', 'black', 'red', 'blue', 'green',
      'yellow', 'orange', 'purple', 'pink', 'gray', 'grey'
    ];
    const lower = value.toLowerCase().trim();
    if (namedColors.includes(lower)) return lower;
  }

  return null;
}
