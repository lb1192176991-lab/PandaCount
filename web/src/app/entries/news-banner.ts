import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { News, namesText, newsCountText } from '../core/audit/news';
import { plural } from '../core/domain/format';
import { Icon } from '../shared/icon';

/** In cima ai movimenti: «3 novità da Bruno e Elena», con «Vedi» (pagina Attività) e «Segna come viste». */
@Component({
  selector: 'app-news-banner',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon],
  template: `
    @if (news.count()) {
      <section class="news-banner" aria-labelledby="news-banner-title">
        <app-icon name="clock" />
        <div class="news-banner__text">
          <p class="news-banner__title" id="news-banner-title">{{ title() }}</p>
          @if (news.mineCount(); as mine) {
            <p class="news-banner__mine">{{ mineText(mine) }}</p>
          }
        </div>
        <div class="news-banner__actions">
          <a class="btn btn--small btn--primary" routerLink="/attivita" i18n="@@entries.news.see">Vedi<span class="visually-hidden"> le novità in Attività</span></a>
          <button type="button" class="btn btn--small btn--ghost" (click)="news.markSeen()" i18n="@@entries.news.markSeen">Segna come viste</button>
        </div>
      </section>
    }
  `,
})
export class NewsBanner {
  protected readonly news = inject(News);

  protected readonly title = computed(() => {
    const count = newsCountText(this.news.count(), this.news.partial());
    const names = namesText(this.news.actors());
    return $localize`:Es. «3 novità da Bruno e Elena»@@entries.news.title:${count}:count: da ${names}:names:`;
  });

  protected mineText(n: number): string {
    return plural(
      n,
      $localize`:@@entries.news.mine.one:${n}:count: movimento ti riguarda`,
      $localize`:@@entries.news.mine.other:${n}:count: movimenti ti riguardano`,
    );
  }
}
