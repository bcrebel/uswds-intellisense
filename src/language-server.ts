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
  TextDocumentPositionParams
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import * as path from 'path';
import { USWDSProjectDetector, UserSettings, USWDSInfo } from './project-detector';
import { extractClasses, ClassInfo } from './class-extractor';
import { extractMixins, MixinInfo } from './mixin-extractor';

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
let classKeys: string[] = [];
let mixinKeys: string[] = [];
let clientSettings: ClientSettings = {};
let refreshTimer: NodeJS.Timeout | null = null;
let lastDetection: USWDSInfo | null = null;
let lastClassError: string | null = null;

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
  if (!workspaceRoot) return;

  const detector = new USWDSProjectDetector(workspaceRoot);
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
    classKeys = [];
    mixinKeys = [];
    return;
  }

  lastDetection = detection;
  lastClassError = null;
  try {
    classCache = extractClasses({
      entryPoint: detection.userSassEntry || null,
      uswdsPath: detection.path,
      includePaths: clientSettings.sassIncludePaths || [],
      workspaceRoot
    });
  } catch (err) {
    lastClassError = String(err);
    connection.console.error(`Class extraction failed: ${lastClassError}`);
    classCache = new Map();
  }

  mixinCache = extractMixins(detection.path);
  classKeys = Array.from(classCache.keys()).sort();
  mixinKeys = Array.from(mixinCache.keys()).sort();

  connection.console.info(
    `Cache sizes: classes=${classKeys.length} mixins=${mixinKeys.length}`
  );
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  if (params.workspaceFolders && params.workspaceFolders.length > 0) {
    workspaceRoot = uriToPath(params.workspaceFolders[0].uri);
  } else {
    workspaceRoot = params.rootPath || (params.rootUri ? uriToPath(params.rootUri) : null);
  }
  clientSettings = (params.initializationOptions || {}) as ClientSettings;

  refreshCaches().catch(err => {
    connection.console.error(`Failed to initialize caches: ${err}`);
  });

  return {
    capabilities: {
      completionProvider: {
        triggerCharacters: ['"', "'", ' ', '-', '@']
      },
      hoverProvider: true,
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
    workspaceRoot,
    classError: lastClassError,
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
    return classKeys
      .filter(name => name.startsWith(prefix))
      .slice(0, 200)
      .map(name => ({
        label: name,
        kind: CompletionItemKind.Value,
        detail: classCache.get(name)?.css
      }));
  }

  if (isMixinIncludeContext(line)) {
    const prefix = getMixinPrefix(line);
    return mixinKeys
      .filter(name => name.startsWith(prefix))
      .map(name => ({
        label: name,
        kind: CompletionItemKind.Function,
        detail: formatMixinSignature(mixinCache.get(name))
      }));
  }

  return [];
});

connection.onHover((params: TextDocumentPositionParams) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;

  const word = getWordAtPosition(doc, params.position.line, params.position.character);
  if (!word) return null;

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

function uriToPath(uri: string): string {
  const filePath = uri.replace('file://', '');
  return path.normalize(decodeURIComponent(filePath));
}
