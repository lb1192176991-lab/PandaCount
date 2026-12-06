/**
 * Salva un Blob come file. Il contenuto arriva da fetch con l'header Authorization: il token non
 * finisce mai in un URL (niente link diretti all'API con il token in query string).
 */
export function saveBlob(blob: Blob, fileName: string, doc: Document = document): void {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Nome del file da Content-Disposition (filename o filename*), altrimenti il default. */
export function fileNameFrom(contentDisposition: string | null, fallback: string): string {
  if (!contentDisposition) return fallback;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(contentDisposition);
  if (star) {
    try {
      return sanitizeFileName(decodeURIComponent(star[1].trim()), fallback);
    } catch {
      /* nome non decodificabile: si prova con filename= */
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(contentDisposition);
  return plain ? sanitizeFileName(plain[1].trim(), fallback) : fallback;
}

function sanitizeFileName(name: string, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[/\\?%*:|"<>\u0000-\u001f]/g, '_').trim();
  return clean || fallback;
}
