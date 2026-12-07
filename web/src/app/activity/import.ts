import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { ImportResult } from '../core/http/api';
import { TricountImport } from '../core/http/tricount-import';
import { plural } from '../core/domain/format';
import { Connectivity } from '../core/http/connectivity';
import { GroupSession } from '../core/group/session';
import { Toasts, messageOf } from '../core/ui/ui';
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
    <a class="back" routerLink="/gruppo" i18n="@@activity.import.back"><app-icon name="chevronLeft" /> Gruppo</a>
    <div class="page__head">
      <h1 class="page__title" i18n="@@activity.import.title">Importa da Tricount</h1>
      <p class="muted" i18n="@@activity.import.intro">
        Tricount esporta due file JSON: <strong>spese</strong> e <strong>rimborsi</strong>. Selezionali insieme: senza i rimborsi
        i saldi non tornano. Puoi ripetere l'importazione: i movimenti già presenti vengono saltati.
      </p>
    </div>

    @if (session.readOnly()) {
      <p class="card" role="alert" i18n="@@activity.import.archived">Il gruppo è archiviato: non si può importare.</p>
    } @else if (offline()) {
      <p class="card" role="alert" i18n="@@activity.import.offline">Sei offline: per importare serve la rete.</p>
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
        <span class="dropzone__title" i18n="@@activity.import.pick">{files().length, plural, =0 {Scegli i file JSON} other {Cambia file}}</span>
        <span class="muted small" i18n="@@activity.import.maxSize">Massimo 5 MB in totale</span>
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
        <p class="muted center" role="status" i18n="@@activity.import.analyzing">Analisi dei file…</p>
      }

      @if (preview(); as p) {
        <section class="card stack" aria-live="polite">
          <h2 class="card__title">{{ previewTitle(p) }}</h2>
          <dl class="stats">
            <div><dt i18n="@@activity.import.stats.rows">Righe lette</dt><dd>{{ p.totalRows }}</dd></div>
            <div><dt i18n="@@activity.import.stats.entries">{p.imported, select, true {Movimenti importati} other {Da importare}}</dt><dd>{{ p.entriesToImport }}</dd></div>
            <div><dt i18n="@@activity.import.stats.duplicates">Duplicati saltati</dt><dd>{{ p.duplicates }}</dd></div>
            @if (p.skippedDeleted) {
              <div><dt i18n="@@activity.import.stats.skippedDeleted">Già eliminati, saltati</dt><dd>{{ p.skippedDeleted }}</dd></div>
            }
          </dl>
          @if (p.newMembers.length) {
            <p><strong i18n="@@activity.import.newMembers">Membri nuovi ({{ p.newMembers.length }}):</strong> {{ p.newMembers.join(', ') }}</p>
          }
          @if (p.errors.length) {
            <p i18n="@@activity.import.errors.intro">Nessun movimento è stato importato. Correggi queste righe:</p>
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
            <a class="btn btn--primary" routerLink="/saldi" i18n="@@activity.import.goToBalances">Vai ai saldi <app-icon name="arrowRight" /></a>
          } @else if (!p.errors.length) {
            <button type="button" class="btn btn--primary btn--large" [disabled]="importing() || p.entriesToImport === 0" (click)="confirm()">
              {{ confirmLabel(p) }}
            </button>
          }
        </section>
      }
    }
  `,
})
export class ImportPage {
  protected readonly session = inject(GroupSession);
  private readonly importer = inject(TricountImport);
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

  /** Titolo del riquadro dell'anteprima (o dell'esito). */
  protected previewTitle(p: ImportResult): string {
    if (p.imported) return $localize`:@@activity.import.preview.done:Importazione completata`;
    if (p.errors.length) return $localize`:@@activity.import.preview.errors:Ci sono errori`;
    return $localize`:@@activity.import.preview.title:Anteprima`;
  }

  /** Testo del pulsante che conferma l'importazione. */
  protected confirmLabel(p: ImportResult): string {
    if (this.importing()) return $localize`:@@activity.import.confirm.busy:Importazione in corso…`;
    const n = p.entriesToImport;
    if (!n) return $localize`:@@activity.import.confirm.nothing:Niente di nuovo da importare`;
    const count = plural(n, $localize`:@@common.count.entries.one:${n}:count: movimento`, $localize`:@@common.count.entries.other:${n}:count: movimenti`);
    return $localize`:@@activity.import.confirm.label:Importa ${count}:count:`;
  }

  /** Dove sta l'errore: "spese.json, riga 3", "spese.json", "riga 3" oppure niente. */
  protected where(err: { file?: string | null; row: number }): string {
    return [err.file, err.row ? $localize`:@@activity.import.errors.row:riga ${err.row}:row:` : ''].filter(Boolean).join(', ');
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
      this.error.set($localize`:@@activity.import.error.tooLarge:I file superano i 5 MB in totale.`);
      return;
    }
    this.analyzing.set(true);
    this.importer.send(files, true).then(
      (result) => {
        if (selection !== this.selection) return;
        this.analysis.set({ files, result });
        this.analyzing.set(false);
      },
      (err: unknown) => {
        if (selection !== this.selection) return;
        this.error.set(messageOf(err, $localize`:@@activity.import.error.failed:Importazione non riuscita.`));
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
      const result = await this.importer.send(a.files, false);
      if (selection === this.selection) this.analysis.set({ files: a.files, result });
      if (result.imported) {
        this.session.changed();
        const n = result.entriesToImport;
        this.toasts.show(
          n === 1 ? $localize`:@@activity.import.done.one:Importato 1 movimento.` : $localize`:@@activity.import.done.other:Importati ${n}:count: movimenti.`,
          'success',
        );
        await this.session.reloadMembers().catch(() => undefined);
      }
    } catch (err) {
      this.error.set(messageOf(err, $localize`:@@activity.import.error.failed:Importazione non riuscita.`));
    } finally {
      this.importing.set(false);
    }
  }
}
