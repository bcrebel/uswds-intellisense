import * as fs from 'fs';
import * as path from 'path';
import { globSync } from 'glob';

export interface UserSettings {
  entryPoint?: string | null;
  customPath?: string | null;
  customSassPaths?: string[];
}

export interface DetectorLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

const noopLogger: DetectorLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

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
  private logger: DetectorLogger;

  constructor(workspacePath: string, logger: DetectorLogger = noopLogger) {
    this.workspacePath = workspacePath;
    this.logger = logger;
  }

  async detect(settings: UserSettings = {}): Promise<USWDSInfo | null> {
    this.logger.info(`[detect] workspacePath=${this.workspacePath}`);
    this.logger.info(`[detect] process.cwd=${process.cwd()}`);

    const mergedSettings = this.mergeUserSettings(settings);
    this.logger.info(
      `[detect] mergedSettings entryPoint=${mergedSettings.entryPoint || '(none)'} ` +
        `customPath=${mergedSettings.customPath || '(none)'} ` +
        `customSassPaths=${(mergedSettings.customSassPaths || []).length}`
    );

    const npmInstall = this.findInNodeModules(mergedSettings);
    if (npmInstall) {
      this.logger.info(`[detect] USWDS install found at ${npmInstall.path}`);
      let userSassEntry: string | null = null;

      if (mergedSettings.entryPoint) {
        const resolvedEntry = this.resolveEntryPath(mergedSettings.entryPoint);
        this.logger.info(
          `[detect] configured entryPoint=${mergedSettings.entryPoint} resolved=${resolvedEntry || '(null)'} exists=${
            resolvedEntry ? fs.existsSync(resolvedEntry) : false
          }`
        );
        if (resolvedEntry && fs.existsSync(resolvedEntry)) {
          userSassEntry = resolvedEntry;
        }
      }

      if (!userSassEntry) {
        userSassEntry = await this.findUserSassEntry();
      }

      if (userSassEntry) {
        this.logger.info(`[detect] userSassEntry=${userSassEntry}`);
        npmInstall.userSassEntry = userSassEntry;
      } else {
        this.logger.warn(`[detect] no userSassEntry found under ${this.workspacePath}`);
      }

      return npmInstall;
    }

    this.logger.warn(`[detect] no USWDS install found under ${this.workspacePath}`);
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
    if (customPath) {
      this.logger.info(`[findInNodeModules] trying customPath=${customPath} valid=${this.isValidUSWDSInstall(customPath)}`);
      if (this.isValidUSWDSInstall(customPath)) {
        return this.getUSWDSInfo(customPath);
      }
    }

    // Always prefer the modern scoped @uswds/uswds (3.x) over the legacy
    // unscoped `uswds` (2.x) package, which may be present as a transitive dep.
    const scoped = this.findCandidate(true);
    if (scoped) return scoped;

    const legacy = this.findCandidate(false);
    if (legacy) return legacy;

    return null;
  }

  /** Search for a USWDS install. Scoped = @uswds/uswds (3.x), else legacy `uswds` (2.x). */
  private findCandidate(scoped: boolean): USWDSInfo | null {
    const pkgSubPath = scoped ? path.join('@uswds', 'uswds') : 'uswds';
    const pnpmPrefix = scoped ? '@uswds+uswds@' : 'uswds@';
    const label = scoped ? 'scoped' : 'legacy';

    // 1. Direct: workspaceRoot/node_modules/<pkg>
    const direct = path.join(this.workspacePath, 'node_modules', pkgSubPath);
    const directValid = this.isValidUSWDSInstall(direct);
    this.logger.info(`[findInNodeModules] ${label} candidate=${direct} valid=${directValid}`);
    if (directValid) return this.getUSWDSInfo(direct);

    // 2. pnpm store: workspaceRoot/node_modules/.pnpm/<pkgPnpmName>@*/node_modules/<pkg>
    const pnpmDir = path.join(this.workspacePath, 'node_modules', '.pnpm');
    if (fs.existsSync(pnpmDir)) {
      try {
        const matches = fs
          .readdirSync(pnpmDir)
          .filter(f => f.startsWith(pnpmPrefix))
          .sort()
          .reverse(); // highest version first
        for (const match of matches) {
          const fullPath = path.join(pnpmDir, match, 'node_modules', pkgSubPath);
          const valid = this.isValidUSWDSInstall(fullPath);
          this.logger.info(`[findInNodeModules] ${label} pnpm candidate=${fullPath} valid=${valid}`);
          if (valid) return this.getUSWDSInfo(fullPath);
        }
      } catch {
        // skip
      }
    }

    // 3. Workspace-local: scan all node_modules under workspaceRoot.
    const globPattern = scoped
      ? '**/node_modules/@uswds/uswds/package.json'
      : '**/node_modules/uswds/package.json';
    const pkgPaths = globSync(globPattern, {
      cwd: this.workspacePath,
      nodir: true,
      ignore: ['**/node_modules/**/node_modules/**', '**/.pnpm/**']
    });
    this.logger.info(`[findInNodeModules] ${label} monorepo glob hits: ${pkgPaths.length}`);
    for (const pkgPath of pkgPaths) {
      const fullPath = path.join(this.workspacePath, pkgPath);
      const installPath = path.dirname(fullPath);
      const valid = this.isValidUSWDSInstall(installPath);
      this.logger.info(`[findInNodeModules] ${label} monorepo candidate=${installPath} valid=${valid}`);
      if (valid) return this.getUSWDSInfo(installPath);
    }

    // 4. Legacy-only fallback: src/node_modules/uswds
    if (!scoped) {
      const srcFallback = path.join(this.workspacePath, 'src', 'node_modules', 'uswds');
      const valid = this.isValidUSWDSInstall(srcFallback);
      this.logger.info(`[findInNodeModules] legacy src fallback=${srcFallback} valid=${valid}`);
      if (valid) return this.getUSWDSInfo(srcFallback);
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
      ignore: [
        '**/node_modules/**',
        '**/dist/**',
        '**/build/**',
        '**/.git/**',
        '**/coverage/**',
        '**/out/**',
        '**/storybook-static/**',
        '**/.storybook/**'
      ],
      nodir: true
    });

    this.logger.info(
      `[findUserSassEntry] scanning ${sassFiles.length} scss/sass files under ${this.workspacePath}`
    );
    if (sassFiles.length === 0) {
      this.logger.warn(
        `[findUserSassEntry] no scss/sass files found - is workspacePath correct?`
      );
    } else if (sassFiles.length <= 20) {
      this.logger.info(`[findUserSassEntry] files: ${sassFiles.join(', ')}`);
    } else {
      this.logger.info(
        `[findUserSassEntry] first 20 files: ${sassFiles.slice(0, 20).join(', ')}`
      );
    }

    for (const relPath of sassFiles) {
      const fullPath = path.join(this.workspacePath, relPath);
      try {
        const content = fs.readFileSync(fullPath, 'utf-8');
        if (importPatterns.some(pattern => pattern.test(content))) {
          this.logger.info(`[findUserSassEntry] matched import in ${relPath}`);
          return fullPath;
        }
      } catch (err) {
        this.logger.warn(`[findUserSassEntry] failed to read ${relPath}: ${String(err)}`);
        continue;
      }
    }

    this.logger.warn(
      `[findUserSassEntry] none of ${sassFiles.length} files matched USWDS import patterns`
    );
    return null;
  }

  private resolveEntryPath(entryPath: string): string | null {
    if (!entryPath || typeof entryPath !== 'string') return null;
    if (path.isAbsolute(entryPath)) return entryPath;
    return path.join(this.workspacePath, entryPath);
  }
}
