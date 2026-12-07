import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

/** Cache the reader's complete dependency graph, including lazy routes and fonts. */
export function offlineShell(): Plugin {
  let outDir = '';
  let assets: string[] = [];
  let version = '';
  return {
    name: 'afterframe-offline-shell',
    apply: 'build',
    configResolved(config) { outDir = resolve(config.root, config.build.outDir); },
    async generateBundle(_options, bundle) {
      const required = new Set<string>();
      const visit = (name: string) => {
        if (required.has(name)) return;
        const chunk = bundle[name];
        if (!chunk) return;
        required.add(name);
        if (chunk.type === 'chunk') chunk.imports.forEach(visit);
      };
      for (const [name, output] of Object.entries(bundle)) {
        if (output.type === 'chunk' && (output.isEntry || /(?:ComicReader|LibraryPage)\.tsx$/.test(output.facadeModuleId || ''))) visit(name);
        if (output.type === 'asset' && /\.(?:css|woff2?)$/.test(name)) required.add(name);
      }
      assets = [...required].sort().map(name => `/${name}`);
      const hash = createHash('sha256');
      hash.update(await readFile(fileURLToPath(new URL('./public/sw.js', import.meta.url))));
      hash.update(await readFile(fileURLToPath(new URL('./index.html', import.meta.url))));
      for (const name of [...required].sort()) {
        const output = bundle[name];
        hash.update(name);
        hash.update(output.type === 'chunk' ? output.code : output.source);
      }
      version = hash.digest('hex').slice(0, 16);
    },
    async writeBundle() {
      const source = await readFile(fileURLToPath(new URL('./public/sw.js', import.meta.url)), 'utf8');
      await writeFile(resolve(outDir, 'sw.js'), source
        .replace('__AFTERFRAME_BUILD__', version)
        .replace('/* afterframe:offline-assets */', assets.map(url => JSON.stringify(url)).join(',')));
    },
  };
}
