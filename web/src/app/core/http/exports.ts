import { Injectable, inject, signal } from '@angular/core';
import { GroupApi, unwrapWithResponse } from './api';
import { fileNameFrom, saveBlob } from './download';
import { Toasts } from '../ui/ui';

export type ExportKind = 'entries.json' | 'entries.csv' | 'audit.json' | 'audit.csv';

const FALLBACK: Record<ExportKind, string> = {
  'entries.json': 'movimenti.json',
  'entries.csv': 'movimenti.csv',
  'audit.json': 'storico.json',
  'audit.csv': 'storico.csv',
};

/** Export scaricati con fetch + Authorization (mai il token in query string). */
@Injectable({ providedIn: 'root' })
export class Exports {
  private readonly api = inject(GroupApi);
  private readonly toasts = inject(Toasts);
  readonly busy = signal<ExportKind | null>(null);

  async download(kind: ExportKind): Promise<void> {
    if (this.busy()) return;
    this.busy.set(kind);
    try {
      const { data: blob, response } = await unwrapWithResponse(this.call(kind));
      saveBlob(blob, fileNameFrom(response.headers.get('Content-Disposition'), FALLBACK[kind]));
      this.toasts.show($localize`:@@core.http.export.done:File scaricato: ${FALLBACK[kind]}:fileName:.`, 'success');
    } catch (e) {
      this.toasts.error(e);
    } finally {
      this.busy.set(null);
    }
  }

  private call(kind: ExportKind) {
    const c = this.api.client;
    switch (kind) {
      case 'entries.json':
        return c.GET('/api/export/entries.json', { parseAs: 'blob' });
      case 'entries.csv':
        return c.GET('/api/export/entries.csv', { parseAs: 'blob' });
      case 'audit.json':
        return c.GET('/api/export/audit.json', { parseAs: 'blob' });
      case 'audit.csv':
        return c.GET('/api/export/audit.csv', { parseAs: 'blob' });
    }
  }
}
