import { Injectable, inject } from '@angular/core';
import { ApiError, GroupApi, type ImportResult, NETWORK_ERROR_MESSAGE, errorMessage } from './api';

/** Import dei JSON esportati da Tricount (POST /api/import/tricount). */
@Injectable({ providedIn: 'root' })
export class TricountImport {
  private readonly api = inject(GroupApi);

  /**
   * Invia i file in un corpo multipart; con `dryRun` il server restituisce solo l'anteprima. Anche il 422
   * (righe sbagliate) porta un ImportResultDto, che si restituisce così com'è; gli altri errori diventano
   * ApiError come con unwrap.
   */
  async send(files: File[], dryRun: boolean): Promise<ImportResult> {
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
