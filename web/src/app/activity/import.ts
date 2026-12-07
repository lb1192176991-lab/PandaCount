import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ApiError, GroupApi, NETWORK_ERROR_MESSAGE, type ImportResult, errorMessage } from '../core/http/api';
import { plural } from '../core/domain/format';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { Toasts } from '../core/ui/ui';
import { Icon } from '../shared/icon';

const MAX_BYTES = 5 * 1024 * 1024;

/** Anteprima (o esito) legata ai file che l'hanno prodotta: si conferma esattamente quei file. */
interface Analysis {
  files: File[];
  result: ImportResult;
}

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
        i saldi non tornano. Puoi ripetere l'importazione: i movimenti già presenti vengono saltati.
      </p>
    </div>

    @if (session.readOnly()) {
      <p class="card" role="alert">Il gruppo è archiviato: non si può importare.</p>
    } @else if (offline()) {
      <p class="card" role="alert">Sei offline: per importare serve la rete.</p>
    } @else {
      <label class="dropzone" [class.dropzone--filled]="files().length">
        <input
          class="visually-hidden"
          type="file"
          accept=".json,application/json"
          multiple
          [disabled]="importing()"
          (change)="pick($event)"
        />
        <app-icon name="upload" />
        <span class="dropzone__title">{{ files().length ? 'Cambia file' : 'Scegli i file JSON' }}</span>
        <span class="muted small">Massimo 5 MB in totale</span>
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

      @if (analyzing()) {
        <p class="muted center" role="status">Analisi dei file…</p>
      }

      @if (preview(); as p) {
        <section class="card stack" aria-live="polite">
          <h2 class="card__title">{{ p.imported ? 'Importazione completata' : p.errors.length ? 'Ci sono errori' : 'Anteprima' }}</h2>
          <dl class="stats">
            <div><dt>Righe lette</dt><dd>{{ p.totalRows }}</dd></div>
            <div><dt>{{ p.imported ? 'Movimenti importati' : 'Da importare' }}</dt><dd>{{ p.entriesToImport }}</dd></div>
            <div><dt>Duplicati saltati</dt><dd>{{ p.duplicates }}</dd></div>
            @if (p.skippedDeleted) {
              <div><dt>Già eliminati, saltati</dt><dd>{{ p.skippedDeleted }}</dd></div>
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
                  @if (where(err); as w) {
                    <strong>{{ w }}:</strong>
                  }
                  {{ err.message }}
                </li>
              }
            </ul>
          }
          @if (p.imported) {
            <a class="btn btn--primary" routerLink="/saldi">Vai ai saldi <app-icon name="arrowRight" /></a>
          } @else if (!p.errors.length) {
            <button type="button" class="btn btn--primary btn--large" [disabled]="importing() || p.entriesToImport === 0" (click)="confirm()">
              {{ importing() ? 'Importazione in corso…' : p.entriesToImport ? 'Importa ' + count(p.entriesToImport) : 'Niente di nuovo da importare' }}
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
  protected readonly offline = inject(Connectivity).offline;
  protected readonly files = signal<File[]>([]);
  private readonly analysis = signal<Analysis | null>(null);
  /** Mostrata solo se riguarda i file selezionati adesso. */
  protected readonly preview = computed(() => {
    const a = this.analysis();
    return a && a.files === this.files() ? a.result : null;
  });
  protected readonly analyzing = signal(false);
  protected readonly importing = signal(false);
  protected readonly error = signal('');
  /** Ogni selezione ha un numero: le risposte di selezioni superate si scartano. */
  private selection = 0;

  protected size(bytes: number): string {
    return bytes < 1024 ? `${bytes} B` : `${Math.ceil(bytes / 1024)} kB`;
  }

  protected count(n: number): string {
    return plural(n, 'movimento', 'movimenti');
  }

  /** Dove sta l'errore: "spese.json, riga 3", "spese.json", "riga 3" oppure niente. */
  protected where(err: { file?: string | null; row: number }): string {
    return [err.file, err.row ? `riga ${err.row}` : ''].filter(Boolean).join(', ');
  }

  protected pick(e: Event): void {
    const input = e.target as HTMLInputElement;
    this.select(Array.from(input.files ?? []));
  }

  select(files: File[]): void {
    if (this.importing()) return;
    const selection = ++this.selection;
    this.files.set(files);
    this.analysis.set(null);
    this.error.set('');
    this.analyzing.set(false);
    if (!files.length) return;
    if (files.reduce((a, f) => a + f.size, 0) > MAX_BYTES) {
      this.error.set('I file superano i 5 MB in totale.');
      return;
    }
    this.analyzing.set(true);
    this.send(files, true).then(
      (result) => {
        if (selection !== this.selection) return;
        this.analysis.set({ files, result });
        this.analyzing.set(false);
      },
      (err: unknown) => {
        if (selection !== this.selection) return;
        this.error.set(err instanceof Error ? err.message : 'Importazione non riuscita.');
        this.analyzing.set(false);
      },
    );
  }

  /** Importa i file dell'anteprima mostrata (mai una selezione diversa). */
  async confirm(): Promise<void> {
    const a = this.analysis();
    if (!a || a.files !== this.files() || this.importing() || this.analyzing()) return;
    const selection = this.selection;
    this.importing.set(true);
    this.error.set('');
    try {
      const result = await this.send(a.files, false);
      if (selection === this.selection) this.analysis.set({ files: a.files, result });
      if (result.imported) {
        this.session.changed();
        this.toasts.show(result.entriesToImport === 1 ? 'Importato 1 movimento.' : `Importati ${result.entriesToImport} movimenti.`, 'success');
        await this.session.reloadMembers().catch(() => undefined);
      }
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Importazione non riuscita.');
    } finally {
      this.importing.set(false);
    }
  }

  /** POST multipart; 422 (righe sbagliate) restituisce comunque un ImportResultDto. Errori come unwrap. */
  private async send(files: File[], dryRun: boolean): Promise<ImportResult> {
    let res: { data?: unknown; error?: unknown; response: Response };
    try {
      res = await this.api.client.POST('/api/import/tricount', {
        params: { query: { dryRun } },
        // Corpo multipart: un campo "file" per ogni file selezionato.
        body: { file: files as unknown as string[] },
        bodySerializer: () => {
          const form = new FormData();
          for (const f of files) form.append('file', f, f.name);
          return form;
        },
      });
    } catch {
      throw new ApiError(0, NETWORK_ERROR_MESSAGE);
    }
    const { data, error, response } = res;
    if (response.ok && data) return data as ImportResult;
    if (response.status === 422 && error && typeof error === 'object' && 'errors' in error && Array.isArray(error.errors)) {
      return error as ImportResult;
    }
    throw new ApiError(response.status, errorMessage(response.status, error));
  }
}
