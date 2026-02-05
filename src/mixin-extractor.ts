import * as fs from 'fs';
import * as path from 'path';
import { globSync } from 'glob';

export interface MixinInfo {
  name: string;
  params: string[];
  file: string;
}

export function extractMixins(uswdsPath: string): Map<string, MixinInfo> {
  const mixins = new Map<string, MixinInfo>();
  const pattern = path.join(uswdsPath, 'packages', '**', '*.scss');
  const files = globSync(pattern, { nodir: true });

  for (const file of files) {
    let content = '';
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      continue;
    }

    const regex = /@mixin\s+([a-zA-Z0-9_-]+)\s*(?:\(([^)]*)\))?/g;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(content)) !== null) {
      const name = match[1];
      const rawParams = match[2] || '';
      const params = rawParams
        .split(',')
        .map(param => param.trim())
        .filter(Boolean);

      if (!mixins.has(name)) {
        mixins.set(name, { name, params, file });
      }
    }
  }

  return mixins;
}
