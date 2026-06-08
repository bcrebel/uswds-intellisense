# USWDS IntelliSense

A VS Code extension that provides autocomplete, hover, and color previews for [U.S. Web Design System (USWDS)](https://designsystem.digital.gov/) projects. It compiles your project's Sass entry point to discover utility classes, theme tokens, and mixins from your actual theme configuration.

## Features

- **Utility class autocomplete** in `class` and `className` attributes (HTML, JSX, TSX)
- **Mixin autocomplete** and signature help in SCSS/Sass files (`@include`)
- **Hover previews** for utility classes (compiled CSS) and theme variables (`$theme-*`)
- **Color decorators** for resolved `$theme-*` color tokens in SCSS/Sass
- **Automatic project detection** for USWDS 3.x (`@uswds/uswds`) and legacy 2.x (`uswds`)
- **Monorepo support** for npm, Yarn, and pnpm workspaces

## Requirements

- VS Code 1.85 or later
- A project with USWDS installed via npm (or a compatible package manager)
- A Sass entry file that imports USWDS (auto-detected, or configured manually)

## Installation

### From source (development)

```bash
git clone <repository-url>
cd uswds-intellisense
npm install
npm run compile
```

Then press **F5** in VS Code to launch an Extension Development Host, or install the extension locally:

```bash
npm install -g @vscode/vsce   # if needed
vsce package
code --install-extension uswds-intellisense-0.0.1.vsix
```

## Usage

Open a workspace that contains a USWDS project. The extension activates automatically and scans your Sass entry point in the background.

### Class autocomplete

In a `class` or `className` attribute, start typing a utility class name:

```html
<div class="flex-">
```

Select a match from the dropdown to insert the full class name.

![Utility class autocomplete](docs/images/class-autocomplete-annotated.png)

### Mixin autocomplete

In a SCSS file:

```scss
@include u-
```

Autocomplete and signature help appear for USWDS mixins.

![Mixin autocomplete](docs/images/mixin-autocomplete.png)

### Theme token hover

Hover over a `$theme-*` variable in a SCSS file to see its resolved value or color.

![Theme token hover](docs/images/theme-token-hover.png)

### Check status

Run **USWDS IntelliSense: Show Status** from the Command Palette to see whether USWDS was detected, which Sass entry is in use, and how many classes, mixins, and tokens were indexed.

Logs are written to the **USWDS IntelliSense** output channel (View → Output).

## Configuration

Settings can be defined in VS Code or in a `uswds.config.js` file at the workspace root. VS Code settings take precedence when both are set.

| Setting | Description |
|---|---|
| `uswds.installation.path` | Custom path to the USWDS package directory |
| `uswds.sass.entry` | Path to your Sass entry file (relative to workspace root, or absolute) |
| `uswds.sass.includePaths` | Additional Sass include paths |

### Example: VS Code settings

```json
{
  "uswds.sass.entry": "apps/my-app/src/styles/styles.scss",
  "uswds.sass.includePaths": ["apps/my-app/src/styles"]
}
```

### Example: `uswds.config.js`

```js
module.exports = {
  installation: {
    path: './node_modules/@uswds/uswds'
  },
  sass: {
    entryPoint: 'src/styles/styles.scss',
    includePaths: ['src/styles']
  }
};
```

## How detection works

On startup (and when relevant files change), the extension:

1. Finds the USWDS install in `node_modules`, preferring `@uswds/uswds` (3.x) over legacy `uswds` (2.x)
2. Locates your Sass entry file from settings, `uswds.config.js`, or by scanning for files that `@use` / `@forward` USWDS
3. Compiles the entry with your theme configuration to extract utility classes and `$theme-*` token values
4. Indexes mixins from the USWDS package source

In monorepos, the compiler walks `node_modules` directories from the entry file up to the workspace root, so workspace-local packages (common in pnpm and Nx layouts) resolve correctly.

## Supported languages

| Language | Class autocomplete | Mixin autocomplete | Token hover | Color decorators |
|---|---|---|---|---|
| HTML | ✓ | | | |
| JavaScript / JSX | ✓ | | | |
| TypeScript / TSX | ✓ | | | |
| SCSS / Sass | | ✓ | ✓ | ✓ |
| CSS | | | | |

## Development

```bash
npm install
npm run compile    # one-time build
npm run watch      # rebuild on change
```

Press **F5** to launch the Extension Development Host with the `Run USWDS IntelliSense` debug configuration.

### Project structure

```
src/
  extension.ts        # VS Code client, settings, file watchers
  language-server.ts  # LSP server: completion, hover, color provider
  project-detector.ts # USWDS install and Sass entry detection
  sass-compiler.ts    # Sass compilation and import resolution
  class-extractor.ts  # Utility class extraction from compiled CSS
  token-extractor.ts  # $theme-* token resolution
  mixin-extractor.ts  # Mixin indexing from USWDS source
```

## Troubleshooting

**No completions appear**

- Run **USWDS IntelliSense: Show Status** and confirm `USWDS found: Yes`
- Open the **USWDS IntelliSense** output channel and look for detection or Sass compile errors
- If auto-detection fails, set `uswds.sass.entry` explicitly

**Wrong USWDS version detected**

In pnpm monorepos, a legacy `uswds@2.x` transitive dependency may coexist with `@uswds/uswds@3.x`. The extension prefers the scoped 3.x package. If detection is still wrong, set `uswds.installation.path` to your 3.x install.

**Sass compile errors in the output channel**

The extension compiles your real Sass entry with your theme. If a third-party import fails (e.g. a missing package), class and token extraction may be partial. Check that `node_modules` is installed and that the entry file compiles with your project's own build tooling.

**Classes show 0 but mixins are indexed**

Mixin extraction reads USWDS source directly and does not require a successful Sass compile. Class and token extraction require compiling your entry file. A `Class error` in the status output usually points to the failing import.

## License

ISC
