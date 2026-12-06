// Controlla che il client generato (src/app/api/schema.d.ts) corrisponda a docs/openapi.json.
// Usato in CI: se fallisce, eseguire `npm run generate:api` e committare il risultato.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pandacount-api-'));
const generated = join(dir, 'schema.d.ts');
try {
  execFileSync(process.execPath, ['node_modules/openapi-typescript/bin/cli.js', '../docs/openapi.json', '-o', generated], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const expected = readFileSync(generated, 'utf8');
  const actual = readFileSync('src/app/api/schema.d.ts', 'utf8');
  if (expected !== actual) {
    console.error('src/app/api/schema.d.ts non corrisponde a docs/openapi.json: esegui `npm run generate:api`.');
    process.exit(1);
  }
  console.log('Client dell\'API allineato a docs/openapi.json.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
