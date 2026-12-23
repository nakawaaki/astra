// Собирает папку build/app: чат, сервер и окно запуска, без лишнего.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const root = JSON.parse(readFileSync(at('../package.json'), 'utf8'));
rmSync(at('build/app'), { recursive: true, force: true });
mkdirSync(at('build/app/desktop'), { recursive: true });
for (const dir of ['server', 'public']) cpSync(at(`../${dir}`), at(`build/app/${dir}`), { recursive: true });
for (const f of ['main.js', 'friend.js', 'updates.js', 'preload.cjs', 'texts.js', 'address.js', 'home.html', 'home.css', 'home.js', 'icon.png']) {
  cpSync(at(f), at(`build/app/desktop/${f}`));
}
buildSync({
  entryPoints: [at('updater-entry.js')], outfile: at('build/app/desktop/updater.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], legalComments: 'inline', logLevel: 'warning',
});
cpSync(at('../node_modules/@noble/secp256k1'), at('build/app/node_modules/@noble/secp256k1'), { recursive: true });
cpSync(at('../node_modules/ws'), at('build/app/node_modules/ws'), { recursive: true });
writeFileSync(at('build/app/package.json'), JSON.stringify({
  name: 'astra', productName: 'Astra', version: root.version, description: 'Astra', author: 'Astra',
  type: 'module', main: 'desktop/main.js', dependencies: root.dependencies,
}, null, 2));
