import {
  createConnection,
  ProposedFeatures,
  TextDocuments,
  CompletionItem,
  CompletionItemKind,
  InitializeParams,
  InitializeResult,
  MarkupKind,
  SignatureHelp,
  TextDocumentPositionParams,
  ColorInformation,
  Color,
  ColorPresentation,
  ColorPresentationParams
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import * as path from 'path';
import * as fs from 'fs';
import { USWDSProjectDetector, UserSettings, USWDSInfo } from './project-detector';
import { extractAll, ClassInfo } from './class-extractor';
import { extractMixins, MixinInfo } from './mixin-extractor';
import { TokenInfo } from './token-extractor';
import { collectNodeModulesPaths } from './sass-compiler';

function pathExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

function realpathSafe(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return '(unresolved)';
  }
}

interface ClientSettings {
  installationPath?: string;
  sassEntry?: string;
  sassIncludePaths?: string[];
}

const connection = createConnection(ProposedFeatures.all);
const documents: TextDocuments<TextDocument> = new TextDocuments(TextDocument);

let workspaceRoot: string | null = null;
let classCache = new Map<string, ClassInfo>();
let mixinCache = new Map<string, MixinInfo>();
let tokenCache = new Map<string, TokenInfo>();
let classKeys: string[] = [];
let mixinKeys: string[] = [];
let tokenKeys: string[] = [];
let clientSettings: ClientSettings = {};
let refreshTimer: NodeJS.Timeout | null = null;
let lastDetection: USWDSInfo | null = null;
let lastClassError: string | null = null;
let lastTokenError: string | null = null;

function scheduleRefresh() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
  }
  refreshTimer = setTimeout(() => {
    refreshCaches().catch(err => {
      connection.console.error(`Failed to refresh caches: ${err}`);
    });
  }, 250);
}

async function refreshCaches() {
  if (!workspaceRoot) {
    connection.console.warn('[refreshCaches] skipped: workspaceRoot is null');
    return;
  }

  connection.console.info(
    `[refreshCaches] workspaceRoot=${workspaceRoot} ` +
      `sassEntry=${clientSettings.sassEntry || '(none)'} ` +
      `installationPath=${clientSettings.installationPath || '(none)'} ` +
      `sassIncludePaths=${(clientSettings.sassIncludePaths || []).length}`
  );

  const detector = new USWDSProjectDetector(workspaceRoot, {
    info: msg => connection.console.info(msg),
    warn: msg => connection.console.warn(msg),
    error: msg => connection.console.error(msg)
  });
  const detection = await detector.detect({
    entryPoint: clientSettings.sassEntry || null,
    customPath: clientSettings.installationPath || null,
    customSassPaths: clientSettings.sassIncludePaths || []
  } as UserSettings);

  if (!detection) {
    lastDetection = null;
    lastClassError = null;
    classCache = new Map();
    mixinCache = new Map();
    tokenCache = new Map();
    classKeys = [];
    mixinKeys = [];
    tokenKeys = [];
    return;
  }

  lastDetection = detection;
  lastClassError = null;
  lastTokenError = null;

  if (detection.userSassEntry) {
    const nmChain = collectNodeModulesPaths(
      path.dirname(detection.userSassEntry),
      workspaceRoot
    );
    connection.console.info(
      `[refreshCaches] node_modules chain for entry: ${nmChain.join(', ')}`
    );
    connection.console.info(
      `[refreshCaches] uswdsPath=${detection.path} (resolves real path=${realpathSafe(detection.path)})`
    );
    const probeIndex = path.join(detection.path, 'packages', 'uswds-core', '_index.scss');
    connection.console.info(
      `[refreshCaches] probe ${probeIndex} exists=${pathExists(probeIndex)}`
    );

    // Probe known monorepo packages so we can see at a glance whether the
    // workspace-local node_modules scan picked them up.
    for (const nm of nmChain) {
      const mayflower = path.join(nm, '@massds', 'mayflower-assets', 'scss');
      if (pathExists(mayflower)) {
        connection.console.info(
          `[refreshCaches] probe mayflower scss=${mayflower} exists=true (realpath=${realpathSafe(
            mayflower
          )})`
        );
        break;
      }
    }
  }

  // Extract classes AND tokens in a single Sass compilation pass
  try {
    const result = extractAll({
      entryPoint: detection.userSassEntry || null,
      uswdsPath: detection.path,
      includePaths: clientSettings.sassIncludePaths || [],
      workspaceRoot
    });
    classCache = result.classes;
    tokenCache = result.tokenResult.tokens;

    if (result.tokenResult.error) {
      lastTokenError = result.tokenResult.error;
      connection.console.warn(`Token extraction: ${result.tokenResult.error}`);
    }
    connection.console.info(
      `Token scan: ${result.tokenResult.varsFound} vars found in ${result.tokenResult.filesScanned.length} files, ${result.tokenResult.tokens.size} resolved`
    );
  } catch (err) {
    lastClassError = String(err);
    connection.console.error(`Extraction failed: ${lastClassError}`);
    classCache = new Map();
    tokenCache = new Map();
  }

  mixinCache = extractMixins(detection.path);

  classKeys = Array.from(classCache.keys()).sort();
  mixinKeys = Array.from(mixinCache.keys()).sort();
  tokenKeys = Array.from(tokenCache.keys()).sort();

  connection.console.info(
    `Cache sizes: classes=${classKeys.length} mixins=${mixinKeys.length} tokens=${tokenKeys.length}`
  );
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  if (params.workspaceFolders && params.workspaceFolders.length > 0) {
    workspaceRoot = uriToPath(params.workspaceFolders[0].uri);
  } else {
    workspaceRoot = params.rootPath || (params.rootUri ? uriToPath(params.rootUri) : null);
  }
  clientSettings = (params.initializationOptions || {}) as ClientSettings;

  connection.console.info(
    `[onInitialize] workspaceFolders=${
      params.workspaceFolders
        ? params.workspaceFolders.map(f => f.uri).join(', ')
        : '(none)'
    } rootUri=${params.rootUri || '(none)'} rootPath=${params.rootPath || '(none)'}`
  );
  connection.console.info(`[onInitialize] resolved workspaceRoot=${workspaceRoot}`);
  connection.console.info(`[onInitialize] process.cwd=${process.cwd()}`);

  refreshCaches().catch(err => {
    connection.console.error(`Failed to initialize caches: ${err}`);
  });

  return {
    capabilities: {
      completionProvider: {
        triggerCharacters: ['"', "'", ' ', '-', '@'],
        resolveProvider: true
      },
      hoverProvider: true,
      colorProvider: true,
      signatureHelpProvider: {
        triggerCharacters: ['(', ',']
      }
    }
  };
});

connection.onNotification('uswds/configChanged', (settings: ClientSettings) => {
  clientSettings = settings;
  scheduleRefresh();
});

connection.onNotification('uswds/filesChanged', () => {
  scheduleRefresh();
});

connection.onRequest('uswds/status', () => {
  const entry = clientSettings.sassEntry || null;
  return {
    found: Boolean(lastDetection),
    uswdsPath: lastDetection?.path || null,
    version: lastDetection?.version || null,
    packageName: lastDetection?.packageName || null,
    userEntry: lastDetection?.userSassEntry || null,
    classCount: classKeys.length,
    mixinCount: mixinKeys.length,
    tokenCount: tokenKeys.length,
    workspaceRoot,
    classError: lastClassError,
    tokenError: lastTokenError,
    settings: {
      installationPath: clientSettings.installationPath || null,
      sassEntry: entry,
      sassIncludePaths: clientSettings.sassIncludePaths || []
    }
  };
});

connection.onCompletion((params: TextDocumentPositionParams): CompletionItem[] => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];

  const line = getLinePrefix(doc, params.position.line, params.position.character);

  if (isClassAttributeContext(line)) {
    const prefix = getClassPrefix(line);
    const replaceRange = getReplaceRange(params.position, prefix.length);
    return classKeys
      .filter(name => name.startsWith(prefix))
      .slice(0, 200)
      .map(name => {
        const info = classCache.get(name);
        const textEdit = { range: replaceRange, newText: name };
        if (info?.color) {
          return {
            label: name,
            kind: CompletionItemKind.Color,
            detail: info.css,
            documentation: info.color,
            textEdit
          };
        }
        return {
          label: name,
          kind: CompletionItemKind.Constant,
          detail: info?.css,
          textEdit
        };
      });
  }

  if (isMixinIncludeContext(line)) {
    const prefix = getMixinPrefix(line);
    const replaceRange = getReplaceRange(params.position, prefix.length);
    return mixinKeys
      .filter(name => name.startsWith(prefix))
      .map(name => ({
        label: name,
        kind: CompletionItemKind.Function,
        detail: formatMixinSignature(mixinCache.get(name)),
        textEdit: { range: replaceRange, newText: name }
      }));
  }

  return [];
});

connection.onCompletionResolve((item: CompletionItem): CompletionItem => {
  return item;
});

connection.onHover((params: TextDocumentPositionParams) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;

  const word = getWordAtPosition(doc, params.position.line, params.position.character);
  if (!word) return null;

  // Check for Sass variable hover ($theme-* tokens) in SCSS/Sass files
  const uri = params.textDocument.uri;
  if (uri.endsWith('.scss') || uri.endsWith('.sass')) {
    const varWord = getVariableAtPosition(doc, params.position.line, params.position.character);
    if (varWord) {
      const token = tokenCache.get(varWord);
      if (token) {
        const display = token.color
          ? `\`\`\`css\ncolor: ${token.color};\n\`\`\``
          : `\`${token.value}\``;
        return {
          contents: {
            kind: MarkupKind.Markdown,
            value: `**$${varWord}**\n\n${display}`
          }
        };
      }
    }
  }

  if (classCache.has(word)) {
    const css = classCache.get(word)?.css || '';
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**.${word}**\n\n\`\`\`css\n${css}\n\`\`\``
      }
    };
  }

  if (mixinCache.has(word)) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `**${formatMixinSignature(mixinCache.get(word))}**`
      }
    };
  }

  return null;
});

connection.onSignatureHelp((params: TextDocumentPositionParams): SignatureHelp | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;

  const line = getLinePrefix(doc, params.position.line, params.position.character);
  const mixinName = getMixinNameForSignature(line);
  if (!mixinName || !mixinCache.has(mixinName)) return null;

  const mixin = mixinCache.get(mixinName);
  const signatureLabel = formatMixinSignature(mixin);
  const parameters = mixin?.params.map(param => ({ label: param })) || [];

  return {
    signatures: [
      {
        label: signatureLabel,
        parameters
      }
    ],
    activeSignature: 0,
    activeParameter: Math.max(0, line.split(',').length - 1)
  };
});

connection.onDocumentColor((params): ColorInformation[] => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  if (tokenKeys.length === 0) return [];

  const uri = params.textDocument.uri;
  if (!uri.endsWith('.scss') && !uri.endsWith('.sass')) return [];

  const colors: ColorInformation[] = [];
  const text = doc.getText();
  const varRegex = /\$theme-[a-zA-Z0-9_-]+/g;
  let match: RegExpExecArray | null;

  while ((match = varRegex.exec(text)) !== null) {
    const varName = match[0].slice(1);
    const token = tokenCache.get(varName);
    if (!token?.color) continue;

    const color = parseColorToRGBA(token.color);
    if (!color) continue;

    const startPos = doc.positionAt(match.index);
    const endPos = doc.positionAt(match.index + match[0].length);

    // Skip if this is a declaration whose value already has a literal color
    // (VS Code natively shows a square for hex values, avoid duplicates)
    const lineText = doc.getText({
      start: { line: startPos.line, character: 0 },
      end: { line: startPos.line, character: Number.MAX_SAFE_INTEGER }
    });
    const colonIdx = lineText.indexOf(':', match.index - doc.offsetAt({ line: startPos.line, character: 0 }));
    if (colonIdx !== -1) {
      const valueText = lineText.slice(colonIdx + 1);
      if (/#(?:[0-9a-fA-F]{3,4}){1,2}\b/.test(valueText) ||
          /\b(rgba?|hsla?)\(/.test(valueText)) {
        continue;
      }
    }

    colors.push({
      range: { start: startPos, end: endPos },
      color
    });
  }

  return colors;
});

connection.onColorPresentation((_params: ColorPresentationParams): ColorPresentation[] => {
  return [];
});

documents.listen(connection);
connection.listen();

function getLinePrefix(doc: TextDocument, line: number, character: number): string {
  const range = {
    start: { line, character: 0 },
    end: { line, character }
  };
  return doc.getText(range);
}

function isClassAttributeContext(text: string): boolean {
  return /\bclass(Name)?\s*=\s*["'][^"']*$/.test(text);
}

function getClassPrefix(text: string): string {
  const match = text.match(/\bclass(Name)?\s*=\s*["']([^"']*)$/);
  if (!match) return '';
  const value = match[2];
  const parts = value.split(/\s+/);
  return parts[parts.length - 1] || '';
}

/** Range covering the partial token already typed, so completion replaces it instead of appending. */
function getReplaceRange(
  position: { line: number; character: number },
  prefixLength: number
): { start: { line: number; character: number }; end: { line: number; character: number } } {
  return {
    start: { line: position.line, character: position.character - prefixLength },
    end: { line: position.line, character: position.character }
  };
}

function isMixinIncludeContext(text: string): boolean {
  return /@include\s+[a-zA-Z0-9_-]*$/.test(text);
}

function getMixinPrefix(text: string): string {
  const match = text.match(/@include\s+([a-zA-Z0-9_-]*)$/);
  return match ? match[1] : '';
}

function getMixinNameForSignature(text: string): string | null {
  const match = text.match(/@include\s+([a-zA-Z0-9_-]+)\s*\([^)]*$/);
  return match ? match[1] : null;
}

function formatMixinSignature(mixin?: MixinInfo): string {
  if (!mixin) return '';
  const params = mixin.params.length ? mixin.params.join(', ') : '';
  return `${mixin.name}(${params})`;
}

/**
 * Get a Sass variable name at the cursor position (without the $ prefix).
 * Returns null if the cursor isn't on a $variable.
 */
function getVariableAtPosition(doc: TextDocument, line: number, character: number): string | null {
  const lineText = doc.getText({
    start: { line, character: 0 },
    end: { line, character: Number.MAX_SAFE_INTEGER }
  });

  // Walk backwards from cursor to find $
  const left = lineText.slice(0, character);
  const right = lineText.slice(character);

  const leftMatch = left.match(/\$([a-zA-Z0-9_-]*)$/);
  if (!leftMatch) return null;

  const rightMatch = right.match(/^([a-zA-Z0-9_-]*)/);
  const varName = `${leftMatch[1]}${rightMatch ? rightMatch[1] : ''}`;
  return varName || null;
}

function getWordAtPosition(doc: TextDocument, line: number, character: number): string | null {
  const lineText = doc.getText({
    start: { line, character: 0 },
    end: { line, character: Number.MAX_SAFE_INTEGER }
  });
  const left = lineText.slice(0, character);
  const right = lineText.slice(character);

  const leftMatch = left.match(/[a-zA-Z0-9_-]+$/);
  const rightMatch = right.match(/^[a-zA-Z0-9_-]+/);
  const word = `${leftMatch ? leftMatch[0] : ''}${rightMatch ? rightMatch[0] : ''}`;
  return word || null;
}

function parseColorToRGBA(color: string): Color | null {
  const hex = color.match(/^#([0-9a-fA-F]{3,8})$/);
  if (hex) {
    const h = hex[1];
    let r: number, g: number, b: number, a = 1;
    if (h.length === 3) {
      r = parseInt(h[0] + h[0], 16) / 255;
      g = parseInt(h[1] + h[1], 16) / 255;
      b = parseInt(h[2] + h[2], 16) / 255;
    } else if (h.length === 4) {
      r = parseInt(h[0] + h[0], 16) / 255;
      g = parseInt(h[1] + h[1], 16) / 255;
      b = parseInt(h[2] + h[2], 16) / 255;
      a = parseInt(h[3] + h[3], 16) / 255;
    } else if (h.length === 6) {
      r = parseInt(h.slice(0, 2), 16) / 255;
      g = parseInt(h.slice(2, 4), 16) / 255;
      b = parseInt(h.slice(4, 6), 16) / 255;
    } else if (h.length === 8) {
      r = parseInt(h.slice(0, 2), 16) / 255;
      g = parseInt(h.slice(2, 4), 16) / 255;
      b = parseInt(h.slice(4, 6), 16) / 255;
      a = parseInt(h.slice(6, 8), 16) / 255;
    } else {
      return null;
    }
    return { red: r, green: g, blue: b, alpha: a };
  }

  const rgbMatch = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)/);
  if (rgbMatch) {
    return {
      red: parseInt(rgbMatch[1]) / 255,
      green: parseInt(rgbMatch[2]) / 255,
      blue: parseInt(rgbMatch[3]) / 255,
      alpha: rgbMatch[4] ? parseFloat(rgbMatch[4]) : 1
    };
  }

  return null;
}

function uriToPath(uri: string): string {
  const filePath = uri.replace('file://', '');
  return path.normalize(decodeURIComponent(filePath));
}
