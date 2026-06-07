import * as path from 'path';
import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind
} from 'vscode-languageclient/node';

let client: LanguageClient | undefined;

interface StatusResponse {
  found: boolean;
  uswdsPath: string | null;
  version: string | null;
  packageName: string | null;
  userEntry: string | null;
  classCount: number;
  mixinCount: number;
  tokenCount: number;
  workspaceRoot?: string | null;
  classError?: string | null;
  tokenError?: string | null;
  settings?: {
    installationPath?: string | null;
    sassEntry?: string | null;
    sassIncludePaths?: string[];
  };
}

function getClientSettings(folder?: vscode.WorkspaceFolder) {
  const config = vscode.workspace.getConfiguration('uswds', folder?.uri);
  return {
    installationPath: config.get<string>('installation.path') || '',
    sassEntry: config.get<string>('sass.entry') || '',
    sassIncludePaths: config.get<string[]>('sass.includePaths') || []
  };
}

export function activate(context: vscode.ExtensionContext) {
  const output = vscode.window.createOutputChannel('USWDS IntelliSense');
  output.appendLine('Activating USWDS IntelliSense...');

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (workspaceFolder) {
    output.appendLine(`Workspace folder: ${workspaceFolder.uri.fsPath}`);
  } else {
    output.appendLine('Workspace folder: (none)');
  }

  const serverModule = context.asAbsolutePath(
    path.join('out', 'language-server.js')
  );
  output.appendLine(`Server module: ${serverModule}`);

  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: { module: serverModule, transport: TransportKind.ipc }
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'html' },
      { scheme: 'file', language: 'css' },
      { scheme: 'file', language: 'scss' },
      { scheme: 'file', language: 'sass' },
      { scheme: 'file', language: 'javascript' },
      { scheme: 'file', language: 'javascriptreact' },
      { scheme: 'file', language: 'typescriptreact' }
    ],
    initializationOptions: getClientSettings(workspaceFolder),
    outputChannel: output,
    traceOutputChannel: output
  };

  client = new LanguageClient(
    'uswdsIntellisense',
    'USWDS IntelliSense',
    serverOptions,
    clientOptions
  );

  client
    .start()
    .then(() => {
      output.appendLine('Language client started.');
      setTimeout(async () => {
        try {
          const status = await client?.sendRequest<StatusResponse>('uswds/status');
          if (status) {
          output.appendLine(
            `Status: found=${status.found} classes=${status.classCount} mixins=${status.mixinCount} tokens=${status.tokenCount}`
          );
          if (status.workspaceRoot) {
            output.appendLine(`Workspace: ${status.workspaceRoot}`);
          }
          if (status.settings) {
            output.appendLine(
              `Settings: entry=${status.settings.sassEntry || '(none)'} installPath=${
                status.settings.installationPath || '(none)'
              }`
            );
          }
          if (status.classError) {
            output.appendLine(`Class error: ${status.classError}`);
          }
          if (status.tokenError) {
            output.appendLine(`Token error: ${status.tokenError}`);
          }
          } else {
            output.appendLine('Status: no response');
          }
        } catch (err) {
          output.appendLine(`Status request failed: ${String(err)}`);
        }
      }, 750);
    })
    .catch(err => output.appendLine(`Language client failed: ${String(err)}`));

  output.appendLine('Extension activated.');
  output.show(true);

  context.subscriptions.push({
    dispose: () => {
      client?.stop();
      output.dispose();
    }
  });

  const configWatcher = vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration('uswds')) return;
    const settings = getClientSettings(workspaceFolder);
    output.appendLine('Configuration changed. Refreshing settings.');
    client?.sendNotification('uswds/configChanged', settings);
  });
  context.subscriptions.push(configWatcher);

  const watcherPatterns = ['**/*.{scss,sass,css}', '**/uswds.config.js'];
  const ignoreSegments = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    'out',
    '.next',
    'coverage'
  ]);

  const shouldIgnorePath = (uri: vscode.Uri): boolean => {
    const segments = uri.fsPath.split(path.sep);
    return segments.some(segment => ignoreSegments.has(segment));
  };

  for (const pattern of watcherPatterns) {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    const notify = (uri: vscode.Uri) => {
      if (shouldIgnorePath(uri)) return;
      client?.sendNotification('uswds/filesChanged', { pattern });
    };
    watcher.onDidChange(notify);
    watcher.onDidCreate(notify);
    watcher.onDidDelete(notify);
    context.subscriptions.push(watcher);
  }

  const statusCommand = vscode.commands.registerCommand('uswds.showStatus', async () => {
    try {
      const status = await client?.sendRequest<StatusResponse>('uswds/status');
      if (!status) {
        vscode.window.showWarningMessage('USWDS IntelliSense: No status available.');
        return;
      }

      const lines = [
        `USWDS found: ${status.found ? 'Yes' : 'No'}`,
        status.uswdsPath ? `USWDS path: ${status.uswdsPath}` : null,
        status.packageName ? `Package: ${status.packageName}` : null,
        status.version ? `Version: ${status.version}` : null,
        status.userEntry ? `User entry: ${status.userEntry}` : 'User entry: (none)',
        `Classes: ${status.classCount}`,
        `Mixins: ${status.mixinCount}`,
        `Tokens: ${status.tokenCount}`
      ].filter(Boolean);

      vscode.window.showInformationMessage(lines.join(' | '));
    } catch (err) {
      vscode.window.showErrorMessage(`USWDS IntelliSense status failed: ${String(err)}`);
    }
  });
  context.subscriptions.push(statusCommand);
}

export function deactivate(): Thenable<void> | undefined {
  return client?.stop();
}
