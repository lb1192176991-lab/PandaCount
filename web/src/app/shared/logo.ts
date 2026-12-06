import { ChangeDetectionStrategy, Component } from '@angular/core';

/** Il panda di PandaCount (stesso disegno delle icone della PWA), colori dal tema. */
@Component({
  selector: 'app-logo',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'logo', 'aria-hidden': 'true' },
  template: `<svg viewBox="0 0 64 64" focusable="false">
    <circle class="logo__ear" cx="15" cy="15" r="9" />
    <circle class="logo__ear" cx="49" cy="15" r="9" />
    <circle class="logo__face" cx="32" cy="35" r="24" />
    <ellipse class="logo__patch" cx="22.5" cy="33" rx="6" ry="7.5" transform="rotate(-20 22.5 33)" />
    <ellipse class="logo__patch" cx="41.5" cy="33" rx="6" ry="7.5" transform="rotate(20 41.5 33)" />
    <circle class="logo__eye" cx="23.5" cy="33" r="2.2" />
    <circle class="logo__eye" cx="40.5" cy="33" r="2.2" />
    <ellipse class="logo__nose" cx="32" cy="43" rx="3.6" ry="2.6" />
  </svg>`,
})
export class Logo {}
