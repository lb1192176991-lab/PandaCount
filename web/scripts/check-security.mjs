// Vieta le API che interpretano dati come HTML o aggirano la sanitizzazione di Angular.
// Complementare a ESLint, copre anche i template (.html).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const forbidden = [
  /innerHTML/i,
  /outerHTML/i,
  /insertAdjacentHTML/,
  /bypassSecurityTrust/,
  /document\.write/,
  /\beval\s*\(/,
  /new\s+Function\s*\(/,
  /\[style\]|\[attr\.style\]|\sstyle="/,
  /console\.(log|info|debug|warn)\s*\(/,
];

const offenders = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(ts|html)$/.test(name) && !name.endsWith('.spec.ts') && name !== 'schema.d.ts') {
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const re of forbidden) if (re.test(line)) offenders.push(`${path}:${i + 1}: ${line.trim()}`);
        });
    }
  }
}
walk('src');
if (offenders.length) {
  console.error('API vietate (vedi SECURITY.md):\n' + offenders.join('\n'));
  process.exit(1);
}
console.log('Controllo delle API vietate: ok.');
