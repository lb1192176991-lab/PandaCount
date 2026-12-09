# Sicurezza

## Segnalare una vulnerabilità

Non aprire una issue pubblica. Usa la segnalazione privata di GitHub
("Security" → "Report a vulnerability") su questo repository. Rispondo appena possibile.

## Modello di sicurezza in breve

PandaCount è esposto su internet e non ha account: chi ha il link di un gruppo entra.

- Ogni gruppo ha un token casuale da 256 bit (CSPRNG, base64url). In database c'è solo il suo hash
  SHA-256; il token in chiaro esiste solo nella risposta di creazione o rotazione.
- Il link è `/g#<token>`: il token sta nel fragment, quindi non arriva al server, ai log del proxy
  né nel `Referer`. Il client lo manda come `Authorization: Bearer`.
- L'amministrazione (`/api/admin/*`) usa un segreto separato (`Admin__Token`, almeno 32 caratteri),
  confrontato a tempo costante.
- Ogni query è filtrata sul gruppo ricavato dal token; un id di un altro gruppo risponde 404.
- Rate limiting: tentativi con token sbagliato per IP (IPv6: per /64; un token valido passa sempre),
  richieste per token, import/export. `X-Forwarded-For` è accettato solo dai proxy in `Proxy__KnownNetworks`.
- L'immagine pubblicata è la stessa scansionata da Trivy: push per digest, scansione del digest,
  solo dopo i tag. Nelle pull request la pipeline non ha permessi di scrittura.
- Frontend: il token del gruppo si legge dal fragment, si toglie subito dalla barra con
  `history.replaceState`, si verifica con `/api/me` e solo allora si salva in `localStorage`; non va mai
  in URL né nella console. Gli export si scaricano con `fetch` e l'header `Authorization`. Il token di
  amministrazione resta solo nella memoria della pagina `/admin` (mai `localStorage`/`sessionStorage`).
  Nessun `innerHTML` né `bypassSecurityTrust*`: i dati sono sempre testo. `scripts/check-security.mjs` (lint in CI) vieta anche attributi `style`, URL con binding (`[href]`, `[attr.href]`...), `setAttribute`, `window.open` e navigazioni con `location`, con eccezioni esplicite e motivate.
- Header: CSP stretta senza `unsafe-inline`/`unsafe-eval`, Trusted Types limitati alle policy di
  Angular e a quella che registra il service worker (`trusted-types angular angular#bundler pandacount#sw`;
  `pandacount#sw` restituisce solo l'URL costante `/ngsw-worker.js`), HSTS, `nosniff`, `Referrer-Policy:
  no-referrer`, `Permissions-Policy`, COOP/CORP `same-origin`, `X-Robots-Tag: noindex`, niente `Server`.
  Nessun cookie e nessun CORS.
- Uso offline (PWA): il service worker mette in cache solo i file dell'app; le chiamate a `/api` hanno
  l'header `ngsw-bypass` e non passano dal worker, quindi nessuna risposta con dati del gruppo finisce in
  Cache Storage. I dati dell'ultima sincronizzazione stanno in IndexedDB, separati per gruppo, e vengono
  eliminati con "Rimuovi dal dispositivo" e quando il server rifiuta il link (401). Chi ha in mano il
  dispositivo sbloccato li vede anche se il link è stato revocato mentre era offline: è lo stesso livello
  di fiducia del token, che è già in `localStorage`.
- Movimenti aggiunti senza rete: finché non arrivano al server esistono solo sul dispositivo, in IndexedDB
  (`pandacount-outbox`, separato dai dati sincronizzati), con i nomi dei membri citati. Non vengono
  eliminati al 401 (andrebbero persi): restano finché non arrivano, l'utente li scarta o toglie il gruppo
  dal dispositivo, dopo un avviso. Valgono le stesse considerazioni del punto precedente. Il token non è
  salvato con loro: l'invio usa il link salvato in quel momento, e la chiave del nome protetto letta al
  momento dell'invio. Ogni movimento ha un UUID casuale (`Idempotency-Key`) unico per gruppo: il server lo
  conserva per riconoscere i reinvii, non lo restituisce e non lo mette nel backup.
- Storico `audit_events` append-only anche in database (trigger).
- Nei log non finiscono token, header `Authorization`, chiavi dei nomi protetti né corpi delle richieste.
- Pipeline: `npm ci` con `package-lock.json`, `npm audit` (soglia high), CodeQL per C# e TypeScript,
  Dependabot anche per npm.
- Immagine chiseled senza shell, utente non root, compatibile con filesystem in sola lettura.

## Nomi protetti (chiave salvata sul dispositivo)

Facoltativo, membro per membro. È un'alternativa volutamente semplice alle passkey: niente WebAuthn,
niente account, niente cookie.

**Come funziona**

- Il dispositivo genera una chiave casuale da 256 bit (`crypto.getRandomValues`, base64url) e la manda al
  server una sola volta, nell'header `X-PandaCount-New-Member-Key`. Il server ne salva solo l'hash SHA-256
  (tabella `member_keys`), come per il token del gruppo. La chiave la genera il client, non il server: così
  non compare mai in una risposta, e una richiesta ripetuta dopo una risposta persa è idempotente. Per
  questo il client salva la chiave in `localStorage` come «in attesa» *prima* di mandarla: se il server la
  registra ma la risposta si perde, il tentativo successivo (o la prossima apertura dell'app) riusa la stessa
  chiave, invece di lasciare il nome protetto da una chiave che nessuno ha. Vale anche per il link personale:
  consumato il link, lo stesso dispositivo completa il riscatto ripresentando la stessa chiave nuova.
- Con almeno una chiave di dispositivo il nome è protetto: `X-PandaCount-Member` con quel membro vale solo
  insieme a `X-PandaCount-Member-Key`. Il confronto è sugli hash, a tempo costante, su tutte le chiavi del
  membro. Senza chiave: `403` con `code` `member_key_required`; chiave sbagliata o non più valida: `403`
  con `code` `member_key_invalid`. Le chiavi sbagliate contano tra i tentativi falliti per IP, come i token
  sbagliati (poi `429`); la chiave giusta passa sempre. Anche quel `429` porta il `code`
  `member_key_invalid`: un dispositivo tolto dall'elenco fa più richieste insieme con la chiave vecchia e
  può superare il limite da solo, e deve capire da qualunque risposta che la chiave va eliminata (da lì in
  poi non la manda più). Il limite resta: frena chi prova chiavi a caso e chi abusa dell'endpoint. Il `code`
  nel `429` non rivela nulla in più, perché una chiave valida non riceve mai un `429` da questo controllo:
  già lo stato dice che quella presentata non lo è.
- La chiave sta in `localStorage` accanto al token del gruppo e viaggia solo in header: mai in un URL, nei
  log, nei corpi delle richieste o in Cache Storage (le chiamate a `/api` non passano dal service worker).
  Si elimina con «Rimuovi questo gruppo dal dispositivo» e quando il server rifiuta proprio quella chiave
  (non per il rifiuto di una richiesta partita prima, senza chiave o con una chiave diversa).
- Il **link personale** (`/g#<token>.<id membro>.<chiave>`) sta nel fragment, come il link del gruppo: non
  arriva al server né nel `Referer`, e l'app lo toglie subito dalla barra. La chiave che contiene non è
  quella di un dispositivo: è monouso, scade dopo 7 giorni, e serve solo a far registrare al dispositivo
  che apre il link una chiave tutta sua. Così ogni dispositivo ha la sua chiave e si revoca da solo, e un
  link rimasto in una chat non resta valido per sempre.
- La prima chiave di un nome la registra chiunque abbia il link del gruppo («primo che arriva», con un lock
  sulla riga del membro: due richieste contemporanee non vincono entrambe). Per aggiungere o togliere
  chiavi, e per creare un link personale, serve una chiave valida di quel membro.
- Un membro protetto lo rinomina, archivia o elimina, e ne cambia i dati di pagamento, solo chi ne presenta
  la chiave (`403` con `code` `member_protected` per gli altri). L'amministrazione può azzerare le chiavi di un membro; il nuovo link
  del gruppo non le tocca (decadono solo i link personali non usati).
- Nello storico: eventi `memberKeyAdded`, `memberKeyRemoved`, `memberKeysReset` (mai chiavi o hash), e
  `actorVerified` sugli eventi fatti con una chiave valida.

**Da cosa protegge**

- Da chi ha il link del gruppo e sceglie il nome di un altro: senza la chiave il server rifiuta. Lo storico
  distingue le modifiche «verificate» (fatte da un dispositivo con la chiave) da quelle solo dichiarate.

**Da cosa non protegge**

- Da chi ha in mano il dispositivo sbloccato, o legge il suo `localStorage`: trova la chiave accanto al
  token del gruppo. È lo stesso livello di fiducia del token.
- Da un XSS sull'origine dell'app: uno script potrebbe leggere chiave e token (le difese sono la CSP
  stretta, Trusted Types e l'assenza di HTML interpretato, come per il token).
- Da chi riceve un link personale ancora valido: finché non è stato usato o scaduto, vale come la chiave.
- Dal «primo che arriva»: chi ha il link può proteggere un nome non suo prima del legittimo proprietario.
  Il rimedio è l'azzeramento dall'amministrazione.
- Dall'amministrazione e da chi ha accesso al database: possono azzerare le chiavi (non leggerle: c'è solo
  l'hash).
- Non limita cosa si può fare nel gruppo: tutti i membri (e gli ospiti) possono ancora aggiungere e
  modificare i movimenti di chiunque. «Verificato» dice chi ha fatto una modifica, non la impedisce.
- Non è un'autenticazione forte: non c'è verifica dell'utente (PIN, impronta) e la chiave non è legata
  all'hardware. Per un gruppo di amici è il compromesso scelto al posto delle passkey.

## Dati di pagamento dei membri

IBAN, nome PayPal.me e nota di un membro sono **visibili a chiunque abbia il link del gruppo**, come i nomi e i
movimenti: non c'è un livello di accesso più ristretto. L'IBAN è un dato personale; il form lo dice e il README
consiglia di indicarlo solo in gruppi di persone fidate.

- Restano nello storico (snapshot dei membri), nell'export dello storico, nei backup e nei dati offline del
  dispositivo anche dopo essere stati tolti dal membro: lo storico è append-only.
- Li modifica chiunque abbia il link, tranne per un nome protetto (serve la sua chiave). Chi ha il link può quindi
  sostituire l'IBAN di un membro non protetto con il proprio: la modifica resta nello storico con l'autore
  dichiarato, ma prima di un bonifico conviene controllare il nome dell'intestatario. Chi vuole evitarlo protegge
  il proprio nome.
- Validazione sul server: IBAN con controllo modulo 97 (ISO 13616), PayPal.me solo lettere e cifre (max 20),
  nota a riga singola senza caratteri di controllo (max 200). Il link «Paga con PayPal» è composto dal client
  con il prefisso costante `https://paypal.me/`, il nome validato e l'importo in cifre (`[href]` ammesso da
  `scripts/check-security.mjs` con un'eccezione motivata); si apre con `rel="noopener noreferrer"`.

## Backup e ripristino di un gruppo

Solo dall'amministrazione (`Admin__Token`): `GET /api/admin/groups/{id}/backup` e `POST /api/admin/groups/restore`.

**Cosa contiene il file di backup**

- Gruppo (id, nome, valuta, date), membri, movimenti (anche eliminati) con quote e importi, tutto lo storico con
  gli snapshot prima/dopo: cioè **tutti i dati del gruppo, nomi compresi**. Va trattato come un dump del
  database: chi lo legge sa tutto del gruppo. Non va committato né lasciato in cartelle condivise.
- Per i nomi protetti: solo l'hash SHA-256 (base64) delle chiavi dei dispositivi, con l'etichetta e le date.
  Le chiavi sono 256 bit casuali: dall'hash non si risale alla chiave.
- **Mai** il token del gruppo né il suo hash, mai le chiavi dei link personali, mai il token di amministrazione.
  Il file da solo non dà accesso a nessuna istanza: per usarlo serve `Admin__Token`.

**Cosa garantisce il ripristino**

- Il gruppo ripristinato ha sempre un token nuovo, generato dal server e mostrato una volta: un hash di token
  scritto nel file viene ignorato, quindi chi prepara un file non può scegliersi il link.
- Il file è trattato come input non fidato, anche se arriva con il token di amministrazione: 25 MB al massimo
  (anche senza `Content-Length`), limiti sul numero di membri, movimenti, eventi, chiavi e quote, annidamento
  del JSON limitato, e ogni campo validato con le regole dell'API (lunghezze, caratteri di controllo, importi,
  somma delle quote uguale al totale, coerenza della valuta estera). Tutto o niente, in una transazione.
- Nessuna riga può finire in un altro gruppo: l'id del gruppo di ogni riga è quello del gruppo creato dal
  ripristino (un `groupId` nel file non conta), pagante, quote e chiavi devono citare membri presenti nel file, e
  il ripristino non sovrascrive mai nulla (solo `INSERT`). Con gli id del file, il ripristino è rifiutato (`409`)
  se un qualsiasi id esiste già nell'istanza, compresi gli id di membri e movimenti che lo storico cita in
  `entityId` e `actorMemberId`; con `newIds=true` ogni id viene rigenerato dal server, anche dentro gli snapshot
  dello storico.
- Lo storico resta append-only: il ripristino inserisce gli eventi (con le date originali) e non usa la deroga
  del trigger riservata alla cancellazione di un gruppo.

**Cosa non garantisce**

- Lo storico ripristinato è quello scritto nel file: chi ha il token di amministrazione e modifica il file a mano
  può ripristinare uno storico diverso da quello vero (date, attori, «verificato»). L'evento finale dello storico
  dice che il gruppo arriva da un backup; l'amministrazione è comunque già fidata (può anche eliminare un gruppo).
- Le chiavi dei nomi protetti ripristinate sono quelle del file: valgono per i dispositivi che avevano già la
  chiave. Un file modificato potrebbe contenere l'hash di una chiave nota a chi l'ha scritto: riguarda solo il
  gruppo che quel file crea. In caso di dubbio si ripristina «come copia» (le chiavi si scartano) o si azzerano
  le protezioni da `/admin`.
- Con gli id del file, gli snapshot `before`/`after` dello storico sono conservati così come sono (ne viene
  controllata solo la forma): sono dati storici, non riferimenti. Chi in futuro riapplica uno snapshot deve
  verificare che i membri citati appartengano al gruppo, come fa ogni altra scrittura.
