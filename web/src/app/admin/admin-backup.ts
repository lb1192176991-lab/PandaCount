import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import createClient from 'openapi-fetch';
import type { paths } from '../api/schema';
import { type AdminGroup, API_BASE_URL, ApiError, ApiStatus, type Schemas, adminAuthMiddleware, unwrap } from '../core/api';
import { fileNameFrom, saveBlob } from '../core/download';
import { plural } from '../core/format';
import { Toasts, copyText, inputChecked, inputValue } from '../core/ui';
import { Icon } from '../shared/icon';

/** Limite del server per il file di ripristino (BackupService.MaxFileBytes). */
export const MAX_BACKUP_BYTES = 25 * 1024 * 1024;

/** `code` dei 409 del ripristino: il gruppo (o suoi elementi) esiste già in questa istanza. */
const ALREADY_HERE = ['backup_group_exists', 'backup_ids_in_use'];

type RestoreResult = Schemas['RestoreGroupResultDto'];

/**
 * Backup e ripristino completo di un gruppo, dentro /admin. Il token admin arriva dal genitore e resta in
 * memoria; il file scaricato passa da fetch con Authorization (mai un link con il token).
 */
@Component({
  selector: 'app-admin-backup',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    <section class="card stack admin-backup" aria-labelledby="admin-backup-title">
      <h2 class="card__title" id="admin-backup-title"><app-icon name="archive" /> Backup e ripristino</h2>
      <p class="muted small">
        Il backup è un file JSON con tutto il gruppo: membri, movimenti (anche eliminati), storico e nomi protetti. Non contiene il
        link del gruppo, ma contiene tutti i suoi dati: custodiscilo con cura.
      </p>

      @if (groups().length) {
        <div class="inline-form">
          <label class="field field--grow">
            <span class="field__label">Gruppo da salvare</span>
            <select class="input" (change)="selected.set(value($event))">
              @for (g of groups(); track g.id) {
                <option [value]="g.id" [selected]="g.id === groupId()">{{ g.name }}{{ g.isArchived ? ' (archiviato)' : '' }}</option>
              }
            </select>
          </label>
          <button type="button" class="btn btn--ghost" [disabled]="!!busy() || !groupId()" (click)="download()">
            <app-icon name="download" /> Scarica backup
          </button>
        </div>
      }

      <form class="stack" (submit)="restore($event)">
        <label class="field">
          <span class="field__label">Ripristina da backup</span>
          <input class="input admin-backup__file" type="file" accept=".json,application/json" [disabled]="!!busy()" (change)="pick($event)" />
        </label>
        <label class="check">
          <input type="checkbox" [checked]="asCopy()" [disabled]="!!busy()" (change)="asCopy.set(checked($event))" />
          <span>Ripristina come copia (id nuovi)</span>
        </label>
        <p class="muted small">
          Il ripristino crea sempre un gruppo nuovo con un link nuovo. Se il gruppo del backup esiste già qui, serve «come copia»:
          tutti gli id vengono rigenerati e i nomi protetti tornano liberi.
        </p>
        @if (error()) {
          <div class="banner banner--danger admin-backup__error" role="alert">
            <p>{{ error() }}</p>
            @if (details().length) {
              <ul class="errors">
                @for (d of details(); track $index) {
                  <li>{{ d }}</li>
                }
              </ul>
            }
          </div>
        }
        <div class="row">
          <button type="submit" class="btn btn--primary" [disabled]="!file() || !!busy()">
            <app-icon name="upload" /> {{ busy() === 'restore' ? 'Ripristino…' : 'Ripristina' }}
          </button>
        </div>
      </form>

      @if (result(); as r) {
        <div class="stack admin-backup__result" role="status">
          <h3 class="card__title"><app-icon name="check" /> Ripristinato «{{ r.group.name }}»</h3>
          <p>{{ summary(r) }}</p>
          <p>Questo è il suo link nuovo. Copialo adesso: <strong>non verrà più mostrato</strong>.</p>
          <label class="field">
            <span class="visually-hidden">Link del gruppo ripristinato</span>
            <input class="input input--mono" readonly [value]="url(r)" (focus)="select($event)" data-testid="restored-link" />
          </label>
          <div class="row">
            <button type="button" class="btn btn--primary" (click)="copy(url(r))"><app-icon name="copy" /> Copia</button>
            <button type="button" class="btn btn--ghost" (click)="result.set(null)">Chiudi</button>
          </div>
        </div>
      }
    </section>
  `,
})
export class AdminBackup {
  /** Token admin del genitore: solo in memoria. */
  readonly token = input.required<string | null>();
  readonly groups = input.required<AdminGroup[]>();
  /** Un gruppo è stato ripristinato: l'elenco del genitore va ricaricato. */
  readonly restored = output<void>();

  private readonly toasts = inject(Toasts);
  private readonly status = inject(ApiStatus);
  private readonly client = createClient<paths>({ baseUrl: inject(API_BASE_URL) });
  protected readonly value = inputValue;
  protected readonly checked = inputChecked;

  protected readonly selected = signal('');
  /** Gruppo scelto, se esiste ancora; altrimenti il primo dell'elenco. */
  protected readonly groupId = computed(() => {
    const groups = this.groups();
    return groups.some((g) => g.id === this.selected()) ? this.selected() : (groups[0]?.id ?? '');
  });
  protected readonly file = signal<File | null>(null);
  protected readonly asCopy = signal(false);
  protected readonly busy = signal<'download' | 'restore' | null>(null);
  protected readonly error = signal('');
  protected readonly details = signal<string[]>([]);
  protected readonly result = signal<RestoreResult | null>(null);

  constructor() {
    this.client.use(adminAuthMiddleware(() => this.token(), { rateLimited: (s) => this.status.rateLimited(s) }));
  }

  protected pick(e: Event): void {
    this.file.set((e.target as HTMLInputElement).files?.[0] ?? null);
    this.fail('');
  }

  protected async download(): Promise<void> {
    const id = this.groupId();
    if (!id || this.busy()) return;
    this.busy.set('download');
    this.fail('');
    try {
      let response: Response | undefined;
      const blob = await unwrap(
        this.client.GET('/api/admin/groups/{id}/backup', { params: { path: { id } }, parseAs: 'blob' }).then((r) => {
          response = r.response;
          return r;
        }),
      );
      const name = fileNameFrom(response?.headers.get('Content-Disposition') ?? null, 'pandacount-backup.json');
      saveBlob(blob, name);
      this.toasts.show(`Backup scaricato: ${name}.`, 'success');
    } catch (e) {
      this.fail(message(e));
    } finally {
      this.busy.set(null);
    }
  }

  protected async restore(e: Event): Promise<void> {
    e.preventDefault();
    const file = this.file();
    if (!file || this.busy()) return;
    this.result.set(null);
    if (file.size > MAX_BACKUP_BYTES) {
      this.fail('Il file è troppo grande: un backup può pesare al massimo 25 MB.');
      return;
    }
    this.busy.set('restore');
    this.fail('');
    try {
      // Il file parte così com'è, come corpo JSON: lo valida il server, campo per campo.
      const restored = await unwrap(
        this.client.POST('/api/admin/groups/restore', {
          params: { query: { newIds: this.asCopy() } },
          body: file as unknown as Schemas['GroupBackupDto'],
          bodySerializer: (body) => body as unknown as Blob,
        }),
      );
      this.result.set(restored);
      this.toasts.show(`Gruppo «${restored.group.name}» ripristinato.`, 'success');
      this.restored.emit();
    } catch (err) {
      if (err instanceof ApiError && err.code && ALREADY_HERE.includes(err.code) && !this.asCopy())
        this.fail('Questo gruppo esiste già in questa istanza. Per averne una seconda copia spunta «Ripristina come copia (id nuovi)» e riprova.');
      else if (err instanceof ApiError && err.status === 400 && Object.keys(err.fieldErrors).length)
        this.fail('Il file non è un backup valido: non è stato ripristinato nulla.', Object.values(err.fieldErrors).flat());
      else this.fail(message(err));
    } finally {
      this.busy.set(null);
    }
  }

  private fail(text: string, details: string[] = []): void {
    this.error.set(text);
    this.details.set(details);
  }

  protected summary(r: RestoreResult): string {
    const parts = [
      plural(r.members, 'membro', 'membri'),
      plural(r.entries, 'movimento', 'movimenti'),
      plural(r.auditEvents, 'evento dello storico', 'eventi dello storico'),
    ];
    const keys = r.newIds
      ? 'Come copia: gli id sono nuovi e i nomi protetti sono tornati liberi.'
      : `${plural(r.memberKeys, 'chiave di nome protetto ripristinata', 'chiavi dei nomi protetti ripristinate')}.`;
    return `${parts.join(', ')}. ${keys}`;
  }

  protected url(r: RestoreResult): string {
    return `${location.origin}${r.link.linkPath}`;
  }

  protected async copy(text: string): Promise<void> {
    if (await copyText(text)) this.toasts.show('Link copiato.', 'success');
    else this.toasts.show('Copia non riuscita: seleziona il link e copialo a mano.', 'error');
  }

  protected select(e: Event): void {
    (e.target as HTMLInputElement).select();
  }
}

function message(e: unknown): string {
  if (e instanceof ApiError && e.status === 401) return 'Token di amministrazione non valido: esci e rientra.';
  return e instanceof Error ? e.message : 'Errore.';
}
