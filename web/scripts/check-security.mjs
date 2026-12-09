// Vieta le API che interpretano dati come HTML, aggirano la sanitizzazione di Angular o portano a URL
// costruiti a runtime. Complementare a ESLint, copre anche i template (.html e template inline).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const forbidden = [
  [/innerHTML/i, 'innerHTML'],
  [/outerHTML/i, 'outerHTML'],
  [/insertAdjacentHTML/, 'insertAdjacentHTML'],
  [/bypassSecurityTrust/, 'bypassSecurityTrust'],
  [/document\.write/, 'document.write'],
  [/\beval\s*\(/, 'eval'],
  [/new\s+Function\s*\(/, 'new Function'],
  // Attributo style: la CSP non ha 'unsafe-inline' (anche con apici singoli). [style.x] è ammesso:
  // Angular lo applica via CSSOM (element.style), che style-src non blocca.
  [/\[style\]|\[attr\.style\]|\sstyle\s*=\s*["']/, 'style inline'],
  [/console\.(log|info|debug|warn)\s*\(/, 'console'],
  // URL non costanti: [href]/[attr.href]/[src]/[attr.src] con binding (href="/costante" è ammesso).
  [/\[(attr\.)?(href|src|xlink:href|formaction|action)\]/, 'URL con binding'],
  [/\.setAttribute\s*\(/, 'setAttribute'],
  [/window\.open\s*\(|\bopen\s*\(\s*['"`]?https?:/, 'window.open'],
  [/location\.href\s*=[^=]|location\s*=[^=]|location\.(assign|replace)\s*\(/, 'navigazione con location'],
  [/\.href\s*=[^=]/, 'assegnazione di href'],
];

// Eccezioni esplicite: file, regola e motivo. Ogni eccezione deve trovare la sua riga (niente eccezioni morte).
const exceptions = [
  {
    file: 'src/app/admin/admin.html',
    rule: 'URL con binding',
    contains: '[href]="l.url"',
    why: "link del gruppo appena creato: location.origin + linkPath restituito dall'API admin (sempre /g#<token>), sanitizzato da Angular",
  },
  {
    file: 'src/app/shared/payment-options.ts',
    rule: 'URL con binding',
    contains: '[href]="url"',
    why: "link PayPal.me di paypalMeUrl(): prefisso costante https://paypal.me/, nome di sole lettere e cifre (validato da server e client) e importo in cifre",
  },
  {
    file: 'src/app/core/http/download.ts',
    rule: 'assegnazione di href',
    contains: 'a.href = url;',
    why: 'URL blob: creato con URL.createObjectURL per scaricare un export già ottenuto con fetch',
  },
];

const offenders = [];
const used = new Set();
function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (/\.(ts|html)$/.test(name) && !name.endsWith('.spec.ts') && name !== 'schema.d.ts') {
      const file = relative('.', path).split('\\').join('/');
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          for (const [re, rule] of forbidden) {
            if (!re.test(line)) continue;
            const ex = exceptions.find((e) => e.file === file && e.rule === rule && line.includes(e.contains));
            if (ex) used.add(ex);
            else offenders.push(`${file}:${i + 1}: [${rule}] ${line.trim()}`);
          }
        });
    }
  }
}
walk('src');
for (const ex of exceptions) if (!used.has(ex)) offenders.push(`eccezione non più usata (toglierla): ${ex.file} [${ex.rule}] ${ex.contains}`);
if (offenders.length) {
  console.error('API vietate (vedi SECURITY.md e le eccezioni in scripts/check-security.mjs):\n' + offenders.join('\n'));
  process.exit(1);
}
console.log(`Controllo delle API vietate: ok (${exceptions.length} eccezioni motivate).`);
