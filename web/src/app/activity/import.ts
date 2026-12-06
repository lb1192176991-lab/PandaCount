import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApiError, GroupApi, type ImportResult } from '../core/api';
import { GroupSession } from '../core/session';
import { Toasts } from '../core/ui';
import { Icon } from '../shared/icon';

const MAX_BYTES = 5 * 1024 * 1024;

/** Import dei JSON di Tricount: più file insieme (spese + rimborsi), anteprima dryRun, poi conferma. */
@Component({
  selector: 'app-import',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon],
  template: `
    <a class="back" routerLink="/gruppo"><app-icon name="chevronLeft" /> Gruppo</a>
    <div class="page__head">
      <h1 class="page__title">Importa da Tricount</h1>
      <p class="muted">
        Tricount esporta due file JSON: <strong>spese</strong> e <strong>rimborsi</strong>. Selezionali insieme: senza i rimborsi
        i saldi non tornano. Puoi reimportare: i movimenti già presenti vengono saltati.
      </p>
    </div>

    @if (session.readOnly()) {
      <p class="card" role="alert">Il gruppo è archiviato: non si può importare.</p>
    } @else {
      <label class="dropzone" [class.dropzone--filled]="files().length">
        <input class="visually-hidden" type="file" accept=".json,application/json" multiple (change)="pick($event)" />
        <app-icon name="upload" />
        <span class="dropzone__title">{{ files().length ? 'Cambia file' : 'Scegli i file JSON' }}</span>
        <span class="muted small">Fino a 5 MB in tutto</span>
      </label>

      @if (files().length) {
        <ul class="card list">
          @for (f of files(); track f.name) {
            <li class="list__item"><app-icon name="receipt" /><span class="list__main">{{ f.name }}</span><span class="list__aside">{{ size(f.size) }}</span></li>
          }
        </ul>
      }

      @if (error()) {
        <p class="banner banner--danger" role="alert"><app-icon name="alert" /> {{ error() }}</p>
      }

      @if (busy() && !preview()) {
        <p class="muted center" role="status">Analisi dei file…</p>
      }

      @if (preview(); as p) {
        <section class="card stack" aria-live="polite">
          <h2 class="card__title">{{ p.imported ? 'Import completato' : p.errors.length ? 'Ci sono errori' : 'Anteprima' }}</h2>
          <dl class="stats">
            <div><dt>Righe lette</dt><dd>{{ p.totalRows }}</dd></div>
            <div><dt>{{ p.imported ? 'Movimenti importati' : 'Da importare' }}</dt><dd>{{ p.entriesToImport }}</dd></div>
            <div><dt>Duplicati saltati</dt><dd>{{ p.duplicates }}</dd></div>
            @if (p.skippedDeleted) {
              <div><dt>Cancellati saltati</dt><dd>{{ p.skippedDeleted }}</dd></div>
            }
          </dl>
          @if (p.newMembers.length) {
            <p><strong>Membri nuovi ({{ p.newMembers.length }}):</strong> {{ p.newMembers.join(', ') }}</p>
          }
          @if (p.errors.length) {
            <p>Nessun movimento è stato importato. Correggi queste righe:</p>
            <ul class="errors">
              @for (err of p.errors; track $index) {
                <li>
                  @if (err.file) {
                    <strong>{{ err.file }}</strong>,
                  }
                  {{ err.row ? 'riga ' + err.row : 'file' }}: {{ err.message }}
                </li>
              }
            </ul>
          }
          @if (p.imported) {
            <a class="btn btn--primary" routerLink="/saldi">Vai ai saldi <app-icon name="arrowRight" /></a>
          } @else if (!p.errors.length) {
            <button type="button" class="btn btn--primary btn--large" [disabled]="busy() || p.entriesToImport === 0" (click)="run(false)">
              {{ busy() ? 'Importazione…' : p.entriesToImport ? 'Importa ' + p.entriesToImport + ' movimenti' : 'Niente di nuovo da importare' }}
            </button>
          }
        </section>
      }
    }
  `,
})
export class ImportPage {
  protected readonly session = inject(GroupSession);
  private readonly api = inject(GroupApi);
  private readonly toasts = inject(Toasts);
  protected readonly files = signal<File[]>([]);
  protected readonly preview = signal<ImportResult | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  protected size(bytes: number): string {
    return bytes < 1024 ? `${bytes} B` : `${Math.ceil(bytes / 1024)} kB`;
  }

  protected pick(e: Event): void {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    this.files.set(files);
    this.preview.set(null);
    this.error.set('');
    if (!files.length) return;
    if (files.reduce((a, f) => a + f.size, 0) > MAX_BYTES) {
      this.error.set('I file superano 5 MB in tutto.');
      return;
    }
    void this.run(true);
  }

  protected async run(dryRun: boolean): Promise<void> {
    if (this.busy() || !this.files().length) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const files = this.files();
      const { data, error, response } = await this.api.client.POST('/api/import/tricount', {
        params: { query: { dryRun } },
        // Corpo multipart: un campo "file" per ogni file selezionato.
        body: { file: files as unknown as string[] },
        bodySerializer: () => {
          const form = new FormData();
          for (const f of files) form.append('file', f, f.name);
          return form;
        },
      });
      // 422: righe sbagliate, il corpo è comunque un ImportResultDto.
      const result = (response.status === 422 ? error : data) as ImportResult | undefined;
      if (result && (response.ok || response.status === 422)) {
        this.preview.set(result);
        if (result.imported) {
          this.session.changed();
          await this.session.reloadMembers();
          this.toasts.show(`Importati ${result.entriesToImport} movimenti.`, 'success');
        }
      } else {
        const p = (error ?? {}) as { title?: string; detail?: string };
        throw new ApiError(response.status, p.detail ?? p.title ?? 'Import non riuscito.');
      }
    } catch (e) {
      this.error.set(e instanceof ApiError || e instanceof Error ? e.message : 'Import non riuscito.');
    } finally {
      this.busy.set(false);
    }
  }
}
