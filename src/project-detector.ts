import * as fs from 'fs';
import * as path from 'path';
import { globSync } from 'glob';

export interface UserSettings {
  entryPoint?: string | null;
  customPath?: string | null;
  customSassPaths?: string[];
}

export interface USWDSInfo {
  path: string;
  version: string;
  packageName: string;
  sassPath: string;
  cssPath: string;
  files: {
    mainSass: string;
    utilitiesSass: string;
    compiledCSS: string;
    mainSassExists: boolean;
    utilitiesSassExists: boolean;
    compiledCSSExists: boolean;
  };
  userSassEntry?: string;
}

export class USWDSProjectDetector {
  private workspacePath: string;

  constructor(workspacePath: string) {
    this.workspacePath = workspacePath;
  }

  async detect(settings: UserSettings = {}): Promise<USWDSInfo | null> {
    const mergedSettings = this.mergeUserSettings(settings);

    const npmInstall = this.findInNodeModules(mergedSettings);
    if (npmInstall) {
      let userSassEntry: string | null = null;

      if (mergedSettings.entryPoint) {
        const resolvedEntry = this.resolveEntryPath(mergedSettings.entryPoint);
        if (resolvedEntry && fs.existsSync(resolvedEntry)) {
          userSassEntry = resolvedEntry;
        }
      }

      if (!userSassEntry) {
        userSassEntry = await this.findUserSassEntry();
      }

      if (userSassEntry) {
        npmInstall.userSassEntry = userSassEntry;
      }

      return npmInstall;
    }

    return null;
  }

  private mergeUserSettings(settings: UserSettings): UserSettings {
    const fileSettings = this.readSettingsFromFile();
    return {
      entryPoint: settings.entryPoint || fileSettings.entryPoint || null,
      customPath: settings.customPath || fileSettings.customPath || null,
      customSassPaths: [
        ...(fileSettings.customSassPaths || []),
        ...(settings.customSassPaths || [])
      ]
    };
  }

  private readSettingsFromFile(): UserSettings {
    const configPath = path.join(this.workspacePath, 'uswds.config.js');
    if (!fs.existsSync(configPath)) {
      return { entryPoint: null, customPath: null, customSassPaths: [] };
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const config = require(configPath);
      const entryPoint =
        (config.sass && (config.sass.entryPoint || config.sass.entry)) ||
        config.entryPoint ||
        null;
      return {
        entryPoint,
        customPath: config.installation ? config.installation.path : null,
        customSassPaths: config.sass ? config.sass.includePaths || [] : []
      };
    } catch {
      return { entryPoint: null, customPath: null, customSassPaths: [] };
    }
  }

  private findInNodeModules(settings: UserSettings): USWDSInfo | null {
    const customPath = settings.customPath ? this.resolveEntryPath(settings.customPath) : null;
    if (customPath && this.isValidUSWDSInstall(customPath)) {
      return this.getUSWDSInfo(customPath);
    }

    const possiblePaths = [
      path.join(this.workspacePath, 'node_modules', 'uswds'),
      path.join(this.workspacePath, 'node_modules', '@uswds', 'uswds'),
      path.join(this.workspacePath, 'node_modules', '.pnpm', 'uswds@*'),
      path.join(this.workspacePath, 'src', 'node_modules', 'uswds')
    ];

    for (const possiblePath of possiblePaths) {
      if (possiblePath.includes('*')) {
        const dir = path.dirname(possiblePath);
        if (fs.existsSync(dir)) {
          const matches = fs.readdirSync(dir).filter(f => f.startsWith('uswds@'));
          if (matches.length > 0) {
            const fullPath = path.join(dir, matches[0], 'node_modules', 'uswds');
            if (this.isValidUSWDSInstall(fullPath)) {
              return this.getUSWDSInfo(fullPath);
            }
          }
        }
      } else if (this.isValidUSWDSInstall(possiblePath)) {
        return this.getUSWDSInfo(possiblePath);
      }
    }

    // Monorepo fallback: search for any nested node_modules
    const packagePaths = globSync('**/node_modules/uswds/package.json', {
      cwd: this.workspacePath,
      nodir: true,
      ignore: ['**/node_modules/**/node_modules/**']
    });
    const scopedPackagePaths = globSync('**/node_modules/@uswds/uswds/package.json', {
      cwd: this.workspacePath,
      nodir: true,
      ignore: ['**/node_modules/**/node_modules/**']
    });

    for (const pkgPath of [...packagePaths, ...scopedPackagePaths]) {
      const fullPath = path.join(this.workspacePath, pkgPath);
      const installPath = path.dirname(fullPath);
      if (this.isValidUSWDSInstall(installPath)) {
        return this.getUSWDSInfo(installPath);
      }
    }

    return null;
  }

  private isValidUSWDSInstall(uswdsPath: string): boolean {
    if (!fs.existsSync(uswdsPath)) {
      return false;
    }
    const packageJsonPath = path.join(uswdsPath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
      return false;
    }
    try {
      const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
      return pkg.name === 'uswds' || pkg.name === '@uswds/uswds';
    } catch {
      return false;
    }
  }

  private getUSWDSInfo(uswdsPath: string): USWDSInfo {
    const packageJsonPath = path.join(uswdsPath, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));

    const info: USWDSInfo = {
      path: uswdsPath,
      version: pkg.version,
      packageName: pkg.name,
      sassPath: path.join(uswdsPath, 'packages'),
      cssPath: path.join(uswdsPath, 'dist', 'css'),
      files: {
        mainSass: path.join(uswdsPath, 'packages', 'uswds.scss'),
        utilitiesSass: path.join(uswdsPath, 'packages', 'uswds-utilities.scss'),
        compiledCSS: path.join(uswdsPath, 'dist', 'css', 'uswds.css'),
        mainSassExists: false,
        utilitiesSassExists: false,
        compiledCSSExists: false
      }
    };

    info.files.mainSassExists = fs.existsSync(info.files.mainSass);
    info.files.utilitiesSassExists = fs.existsSync(info.files.utilitiesSass);
    info.files.compiledCSSExists = fs.existsSync(info.files.compiledCSS);

    return info;
  }

  private async findUserSassEntry(): Promise<string | null> {
    const importPatterns = [
      /@import\s+["']uswds["']/,
      /@use\s+["']uswds["']/,
      /@forward\s+["']uswds["']/,
      /@import\s+["']@uswds\/uswds["']/,
      /@use\s+["']@uswds\/uswds["']/,
      /@use\s+["'](?:\.{1,2}\/|@\/).*uswds-theme["']/,
      /@forward\s+["'](?:\.{1,2}\/|@\/).*uswds-packages["']/
    ];

    // Use glob to find all scss/sass files, respecting monorepo depth
    const sassFiles = globSync('**/*.{scss,sass}', {
      cwd: this.workspacePath,
      ignore: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**', '**/coverage/**', '**/out/**'],
      nodir: true
    });

    for (const relPath of sassFiles) {
      const fullPath = path.join(this.workspacePath, relPath);
      try {
        const content = fs.readFileSync(fullPath, 'utf-8');
        if (importPatterns.some(pattern => pattern.test(content))) {
          return fullPath;
        }
      } catch {
        continue;
      }
    }

    return null;
  }

  private resolveEntryPath(entryPath: string): string | null {
    if (!entryPath || typeof entryPath !== 'string') return null;
    if (path.isAbsolute(entryPath)) return entryPath;
    return path.join(this.workspacePath, entryPath);
  }
}
