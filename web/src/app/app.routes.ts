import { inject } from '@angular/core';
import { type CanActivateChildFn, type CanActivateFn, Router, type Routes } from '@angular/router';
import { DeviceGroups } from './core/group/device-groups';
import { GroupSession } from './core/group/session';

/** "/" : con un gruppo salvato si va ai movimenti, altrimenti la pagina di benvenuto. */
const homeRedirect: CanActivateFn = () => {
  const devices = inject(DeviceGroups);
  const router = inject(Router);
  return devices.active() || devices.groups().length ? router.parseUrl('/movimenti') : true;
};

/** Pagine di un gruppo: serve un gruppo attivo con un link valido; carica /api/me. */
const requireGroup: CanActivateFn = async () => {
  const devices = inject(DeviceGroups);
  const session = inject(GroupSession);
  const router = inject(Router);
  if (!devices.active()) {
    const first = devices.groups().find((g) => !g.invalid) ?? devices.groups()[0];
    if (!first) return router.parseUrl('/');
    devices.activate(first.groupId);
  }
  if (devices.active()?.invalid) return router.parseUrl('/link-non-valido');
  try {
    await session.ensureLoaded();
  } catch {
    // Rete assente o server giù: le pagine mostrano l'errore e permettono di riprovare.
  }
  return devices.active()?.invalid ? router.parseUrl('/link-non-valido') : true;
};

/** Alla prima visita di un gruppo si risponde a "Chi sei?". */
const requireWho: CanActivateChildFn = (_route, state) => {
  const group = inject(DeviceGroups).active();
  if (group && !group.whoChosen && !state.url.startsWith('/chi-sei')) {
    return inject(Router).parseUrl('/chi-sei');
  }
  return true;
};

// Titoli come funzioni: $localize va valutato dopo il caricamento delle traduzioni (main.ts), non all'import.
export const routes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    canActivate: [homeRedirect],
    title: 'PandaCount',
    loadComponent: () => import('./pages/welcome').then((m) => m.WelcomePage),
  },
  { path: 'g', title: 'PandaCount', loadComponent: () => import('./pages/link-entry').then((m) => m.LinkEntryPage) },
  {
    path: 'link-non-valido',
    title: () => $localize`:@@app.title.invalidLink:Link non valido · PandaCount`,
    loadComponent: () => import('./pages/invalid-link').then((m) => m.InvalidLinkPage),
  },
  { path: 'admin', title: () => $localize`:@@app.title.admin:Amministrazione · PandaCount`, loadComponent: () => import('./admin/admin').then((m) => m.AdminPage) },
  {
    path: '',
    canActivate: [requireGroup],
    canActivateChild: [requireWho],
    loadComponent: () => import('./pages/shell').then((m) => m.GroupShell),
    children: [
      { path: 'chi-sei', title: () => $localize`:@@app.title.who:Chi sei? · PandaCount`, loadComponent: () => import('./pages/who').then((m) => m.WhoPage) },
      {
        path: 'movimenti',
        title: () => $localize`:@@app.title.entries:Movimenti · PandaCount`,
        loadComponent: () => import('./entries/entry-list').then((m) => m.EntryListPage),
      },
      {
        path: 'movimenti/nuovo',
        title: () => $localize`:@@app.title.newEntry:Nuovo movimento · PandaCount`,
        loadComponent: () => import('./entries/entry-form').then((m) => m.EntryFormPage),
      },
      {
        path: 'movimenti/da-inviare/:pendingId',
        title: () => $localize`:@@app.title.pendingEntry:Movimento da inviare · PandaCount`,
        loadComponent: () => import('./entries/entry-form').then((m) => m.EntryFormPage),
      },
      {
        path: 'movimenti/:id',
        title: () => $localize`:@@app.title.entry:Movimento · PandaCount`,
        loadComponent: () => import('./entries/entry-detail').then((m) => m.EntryDetailPage),
      },
      {
        path: 'movimenti/:id/modifica',
        title: () => $localize`:@@app.title.editEntry:Modifica movimento · PandaCount`,
        loadComponent: () => import('./entries/entry-form').then((m) => m.EntryFormPage),
      },
      { path: 'saldi', title: () => $localize`:@@app.title.balances:Saldi · PandaCount`, loadComponent: () => import('./balances/balances').then((m) => m.BalancesPage) },
      { path: 'statistiche', title: () => $localize`:@@app.title.stats:Statistiche · PandaCount`, loadComponent: () => import('./stats/stats').then((m) => m.StatsPage) },
      { path: 'membri', title: () => $localize`:@@app.title.members:Membri · PandaCount`, loadComponent: () => import('./balances/members').then((m) => m.MembersPage) },
      { path: 'attivita', title: () => $localize`:@@app.title.activity:Attività · PandaCount`, loadComponent: () => import('./activity/activity').then((m) => m.ActivityPage) },
      { path: 'importa', title: () => $localize`:@@app.title.import:Importa · PandaCount`, loadComponent: () => import('./activity/import').then((m) => m.ImportPage) },
      { path: 'gruppo', title: () => $localize`:@@app.title.group:Gruppo · PandaCount`, loadComponent: () => import('./group/group').then((m) => m.GroupPage) },
    ],
  },
  { path: '**', redirectTo: '' },
];
