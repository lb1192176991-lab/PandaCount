// Controlla che il catalogo dei testi (src/locale/messages.json) corrisponda ai testi marcati nel codice
// (i18n nei template, $localize nel TypeScript). Usato in CI: se fallisce, eseguire `npm run extract-i18n`
// e committare il risultato.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pandacount-i18n-'));
try {
  execFileSync(process.execPath, ['node_modules/@angular/cli/bin/ng.js', 'extract-i18n', '--output-path', dir], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, NG_CLI_ANALYTICS: 'false' },
  });
  const expected = readFileSync(join(dir, 'messages.json'), 'utf8');
  const actual = readFileSync('src/locale/messages.json', 'utf8');
  if (expected !== actual) {
    console.error('src/locale/messages.json non corrisponde ai testi marcati nel codice: esegui `npm run extract-i18n`.');
    process.exit(1);
  }
  const count = Object.keys(JSON.parse(actual).translations).length;
  console.log(`Catalogo dei testi allineato al codice (${count} messaggi).`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
