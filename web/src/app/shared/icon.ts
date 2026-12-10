import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

// Icone a tratto su griglia 24×24, disegnate per PandaCount. Solo attributi SVG legati da Angular:
// nessun HTML interpretato, compatibile con Trusted Types e con la CSP.
const PATHS = {
  plus: ['M12 5v14', 'M5 12h14'],
  list: ['M8 6h12', 'M8 12h12', 'M8 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
  scale: ['M12 4v16', 'M7 20h10', 'M5 8h14', 'M5 8l-3 6a3 3 0 0 0 6 0z', 'M19 8l-3 6a3 3 0 0 0 6 0z', 'M12 4h.01'],
  clock: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18', 'M12 7v5l3 2'],
  group: ['M9 11a3.5 3.5 0 1 0 0-7a3.5 3.5 0 0 0 0 7', 'M2.5 20a6.5 6.5 0 0 1 13 0', 'M16 4.5a3.5 3.5 0 0 1 0 6.5', 'M18 14a6 6 0 0 1 3.5 6'],
  chevronDown: ['M6 9l6 6l6-6'],
  chevronLeft: ['M15 6l-6 6l6 6'],
  chevronRight: ['M9 6l6 6l-6 6'],
  search: ['M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14', 'M16.5 16.5L21 21'],
  filter: ['M4 6h16', 'M7 12h10', 'M10 18h4'],
  x: ['M6 6l12 12', 'M18 6L6 18'],
  check: ['M5 12.5l4.5 4.5L19 7'],
  chart: ['M3 3v16a2 2 0 0 0 2 2h16', 'M18 17V9', 'M13 17V5', 'M8 17v-3'],
  trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3'],
  restore: ['M4 12a8 8 0 1 0 2.3-5.7', 'M4 4v4h4'],
  edit: ['M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z', 'M13.5 6.5l4 4'],
  share: ['M12 3v12', 'M7 8l5-5l5 5', 'M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6'],
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  currency: [
    'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18',
    'M12 7v10',
    'M15 9.5c-.5-1-2-2.5-3-2.5s-3 1.5-3 2.5 1.5 2.5 3 2.5 3 1.5 3 2.5-1.5 2.5-3 2.5-2.5-1.5-3-2.5',
  ],
  download: ['M12 4v11', 'M7 10l5 5l5-5', 'M5 20h14'],
  upload: ['M12 16V5', 'M7 10l5-5l5 5', 'M5 20h14'],
  sun: ['M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8', 'M12 2v2', 'M12 20v2', 'M4.9 4.9l1.4 1.4', 'M17.7 17.7l1.4 1.4', 'M2 12h2', 'M20 12h2', 'M4.9 19.1l1.4-1.4', 'M17.7 6.3l1.4-1.4'],
  moon: ['M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5'],
  monitor: ['M3 5h18v11H3z', 'M8 20h8', 'M12 16v4'],
  eye: ['M2 12s3.5-7 10-7s10 7 10 7s-3.5 7-10 7S2 12 2 12', 'M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6'],
  user: ['M12 12a4 4 0 1 0 0-8a4 4 0 0 0 0 8', 'M4 21a8 8 0 0 1 16 0'],
  archive: ['M3 4h18v4H3z', 'M5 8v12h14V8', 'M10 12h4'],
  refresh: ['M20 11a8 8 0 0 0-14.3-4.9L4 8', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14.3 4.9L20 16', 'M20 20v-4h-4'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  arrowRight: ['M5 12h14', 'M13 6l6 6l-6 6'],
  alert: ['M12 3l10 18H2z', 'M12 10v4', 'M12 17.5h.01'],
  lock: ['M5 11h14v10H5z', 'M8 11V8a4 4 0 0 1 8 0v3'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  receipt: ['M6 3h12v18l-3-2l-3 2l-3-2l-3 2z', 'M9 8h6', 'M9 12h6'],
  transfer: ['M4 8h14', 'M14 4l4 4l-4 4', 'M20 16H6', 'M10 12l-4 4l4 4'],
  income: ['M12 19V5', 'M6 11l6-6l6 6'],
  wallet: ['M3 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 'M3 7l12-4v4', 'M16 13.5h.01'],
  offline: ['M3 3l18 18', 'M8.6 16.4a5 5 0 0 1 6.8 0', 'M5.3 13a9.5 9.5 0 0 1 3.4-2.2', 'M18.7 13a9.5 9.5 0 0 0-4.6-2.6', 'M2 9.3a14.5 14.5 0 0 1 4-2.7', 'M22 9.3a14.5 14.5 0 0 0-11.3-3.7', 'M12 20h.01'],
} as const;

export type IconName = keyof typeof PATHS;

@Component({
  selector: 'app-icon',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'icon', 'aria-hidden': 'true' },
  template: `<svg viewBox="0 0 24 24" focusable="false">
    @for (d of paths(); track $index) {
      <path [attr.d]="d" />
    }
  </svg>`,
})
export class Icon {
  readonly name = input.required<IconName>();
  protected readonly paths = computed(() => PATHS[this.name()]);
}
