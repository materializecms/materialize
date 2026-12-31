[English](security.md) · **Italiano**

# Mettere online Materialize in sicurezza

Materialize protegge da solo il pannello:

- limiti agli accessi falliti, per email e per indirizzo;
- verifica in due passaggi e passkey;
- regole di sicurezza del browser (CSP) sul pannello;
- registro delle attività;
- backup giornalieri del database.

Alcune cose però spettano a chi lo mette online. Questa guida le elenca nell'ordine in cui farle.

Lo stato del tuo sito si vede in **Impostazioni → Sicurezza**: ogni punto da sistemare ha il suo pulsante.

## 1. HTTPS

Il pannello va servito solo in HTTPS, altrimenti password e sessioni viaggiano in chiaro. Le strade più semplici:

- **Hosting con HTTPS incluso** (Render, Railway, Fly.io, un VPS con un pannello): attivalo dalle sue impostazioni.
- **Caddy** davanti a Materialize: ottiene e rinnova da solo i certificati di Let's Encrypt.
- **Cloudflare** (vedi sotto): imposta la cifratura su _Full (strict)_, non su _Flexible_.

Nella configurazione indica l'indirizzo pubblico, che serve anche per SEO, sitemap e passkey:

```ts
site: { name: 'Studio Rossi', url: 'https://www.example.com' },
```

## 2. Dietro un proxy: `trustProxy`

Quasi sempre Materialize sta dietro qualcosa che riceve le richieste per lui: Cloudflare, Nginx, Caddy, o il bilanciatore dell'hosting. In quel caso tutte le richieste sembrano arrivare dall'indirizzo del proxy. Il vero indirizzo di chi si collega sta nell'intestazione `X-Forwarded-For`.

Va detto a Materialize di leggerla:

```ts
// materialize.config.ts
export default defineConfig({
  // …
  server: { port: 4321, trustProxy: true },
})
```

- **Con un proxy e `trustProxy` spento**, i limiti per indirizzo vedono un solo indirizzo, quello del proxy. Venti errori di chiunque bloccano tutti.
- **Senza proxy e `trustProxy` acceso**, chiunque può scrivere un indirizzo falso nell'intestazione e aggirare quei limiti.

Impostazioni → Sicurezza avvisa in entrambi i casi.

Ogni proxy aggiunge in fondo all'intestazione l'indirizzo che ha visto, e quello che viene prima lo può scrivere chiunque: Materialize lo legge da destra. Con un solo proxy (Docker con Caddy, il VPS, Nginx) basta `true`; con due proxy in fila, per esempio Cloudflare davanti a Caddy, è `2`, e a Caddy va detto di fidarsi di Cloudflare: vedi [Cloudflare](#3-cloudflare).

L'ambiente del server viene prima della configurazione: dove c'è `MATERIALIZE_TRUST_PROXY` (Docker e lo script per VPS la mettono a `1`), `trustProxy` in `materialize.config.ts` non conta. Si cambia la variabile.

Se il proxy lo configuri tu, fai ascoltare Materialize solo sul server stesso, così nessuno aggira il proxy chiamando la porta 4321: avvialo con `MATERIALIZE_HOST=127.0.0.1` nell'ambiente. Lo script per VPS lo fa già, e con Docker la porta non è aperta all'esterno.

### Nginx

```nginx
server {
  listen 443 ssl http2;
  server_name www.example.com;
  # certificati: certbot --nginx

  client_max_body_size 30m;   # caricamento di immagini fino a 25 MB

  location / {
    proxy_pass http://127.0.0.1:4321;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    # l'assistente AI risponde a flusso (server-sent events)
    proxy_buffering off;
  }
}
```

Nota `X-Forwarded-For $remote_addr`, non `$proxy_add_x_forwarded_for`. Così Nginx scrive l'indirizzo che vede davvero e non aggiunge quello dichiarato dal visitatore.

### Caddy

```caddy
www.example.com {
  reverse_proxy 127.0.0.1:4321
}
```

Caddy imposta da solo HTTPS e `X-Forwarded-For`.

## 3. Cloudflare

Con il dominio su Cloudflare, il traffico passa dai suoi server prima di arrivare al tuo. Lì si fermano molti attacchi, prima che consumino risorse.

1. **SSL/TLS → Overview**: _Full (strict)_. Sul server serve un certificato valido; va bene anche un _Origin Certificate_ di Cloudflare.
2. **SSL/TLS → Edge Certificates**: attiva _Always Use HTTPS_ e _HSTS_.
3. **Security → WAF → Rate limiting rules**: una regola per i tentativi di accesso, come secondo argine oltre ai limiti di Materialize:
   - _URI Path_ uguale a `/api/auth/login`, metodo `POST`;
   - 10 richieste in 1 minuto per indirizzo → _Block_ per 10 minuti.
4. **Security → Bots**: _Bot Fight Mode_ attivo.
5. **Caching → Cache Rules**: escludi dalla cache `/admin*` e `/api*`. Materialize risponde già con `no-store`, ma una regola esplicita evita sorprese.
6. Sul server, accetta connessioni solo da Cloudflare: [elenco degli indirizzi](https://www.cloudflare.com/ips/), nel firewall o nella configurazione di Nginx. Altrimenti si può aggirare Cloudflare chiamando direttamente l'indirizzo del server.

Poi il server deve sapere chi sono i visitatori, altrimenti li scambia tutti per Cloudflare e pochi errori di chiunque fermano tutti. Dipende da cosa c'è tra Cloudflare e Materialize:

- **Niente**: `trustProxy: true`.
- **Docker, con il nostro `compose.yaml`**: due righe nel file `.env`, con gli [indirizzi di Cloudflare](https://www.cloudflare.com/ips/) separati da spazi, poi `docker compose up -d`:

  ```bash
  TRUSTED_PROXIES=173.245.48.0/20 103.21.244.0/22 …
  MATERIALIZE_TRUST_PROXY=2
  ```

- **Lo script per VPS, o Caddy configurato da te**: in cima a `/etc/caddy/Caddyfile` aggiungi il blocco qui sotto, con tutti gli indirizzi di Cloudflare, poi `sudo systemctl reload caddy`. In `/etc/materialize/env` scrivi `MATERIALIZE_TRUST_PROXY=2`, poi `sudo systemctl restart materialize`.

  ```caddy
  {
    servers {
      trusted_proxies static 173.245.48.0/20 103.21.244.0/22 …
    }
  }
  ```

- **Nginx**: `trustProxy: true`, e invece di `$remote_addr` usa il modulo `real_ip` con gli indirizzi di Cloudflare e l'intestazione `CF-Connecting-IP`.

Senza gli indirizzi di Cloudflare in Caddy, `2` da solo non basta: Caddy sostituisce quello che Cloudflare dice del visitatore con l'indirizzo di Cloudflare stesso.

## 4. Firewall del server

Su un VPS lascia aperte solo le porte che servono:

```bash
ufw default deny incoming
ufw allow 22/tcp     # SSH (meglio con chiavi, senza password)
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

La porta di Materialize (4321) non deve essere raggiungibile da fuori: ci arriva solo il proxy, in locale.

## 5. Persone e accessi

- Attiva la **verifica in due passaggi** per te, oppure aggiungi una **passkey** (Il tuo profilo → Sicurezza). Poi richiedila a tutti, da **Persone**: una passkey vale come secondo passaggio.
- Configura l'**invio delle email** (Impostazioni → Email). Così le persone ricevono gli avvisi di tentativi falliti e di cambi di indirizzo, e i link per una nuova password arrivano da soli.
- Dai il ruolo di amministratore solo a chi deve gestire persone, impostazioni e codice personalizzato. A tutti gli altri basta quello di redattore.
- Ogni tanto guarda Impostazioni → Registro attività, e i token in Impostazioni → AI e MCP: revoca quelli che non servono più.

## 6. Backup

Ogni giorno il server salva nella cartella `backups`, accanto al database (per esempio `.materialize/backups`):

- **una copia del database**. Tiene le ultime 14 copie; il numero si cambia in Impostazioni → Backup;
- **una copia delle immagini** in `backups/media`. Aggiunge solo i file nuovi, perché un originale caricato non cambia mai. Le versioni ridimensionate non servono: il server le rifà. Un'immagine eliminata dalla libreria resta nella copia almeno 30 giorni, e comunque finché c'è un backup del database più vecchio dell'eliminazione.

Queste copie stanno sullo stesso server: se il server si rompe, si perdono con lui. La soluzione consigliata è la **copia fuori dal server**, in Impostazioni → Backup: ogni notte i backup vanno, cifrati, su uno spazio S3 compatibile o in una cartella WebDAV. Come attivarla e come rimettere i backup è spiegato nella [guida](guida/12-aggiornamenti-e-backup.md#copia-fuori-dal-server).

C'è anche **Scarica tutto**: un unico archivio `.tar.gz` con il database, tutte le immagini originali e i caratteri. Come i singoli backup, chiede la tua password: dentro ci sono i messaggi dei visitatori, gli account e le chiavi dei servizi collegati. Si prepara mentre lo scarichi, quindi non occupa spazio sul server anche con molti GB. Tienine una copia altrove, per esempio sul tuo computer o in un cloud.

In alternativa, una copia automatica da un altro computer:

```bash
# ogni notte
rsync -a server:/srv/sito/.materialize/backups/ ~/backup-sito/
```

Per rimettere un backup, ferma il server e, nella cartella del sito:

```bash
# una copia del database: le immagini che mancano tornano da backups/media
npx materialize restore .materialize/backups/content-20261030-031500-auto.db

# oppure l'archivio completo: database, immagini e caratteri
npx materialize restore ~/Scaricati/materialize-2026-10-30.tar.gz
```

Prima di sostituirlo, il database attuale viene salvato a sua volta tra i backup. Così anche un ripristino si può annullare. L'archivio serve anche per spostare il sito su un altro server: installa Materialize e, nella prima schermata dell'installazione, carica l'archivio; oppure, su un sito già installato, Impostazioni → Backup → Ripristina da un archivio. Il server controlla l'archivio (completo, di Materialize, non di una versione più nuova) prima di sostituire qualcosa. Il caricamento è riservato agli amministratori, o a chi ha il link di installazione.

Con un database ospitato (Turso, libSQL), i backup del database li fa il fornitore: controlla che siano attivi nel suo pannello. L'archivio completo contiene comunque immagini e caratteri.

## 7. Aggiornamenti

- **Aggiorna Materialize:** le correzioni di sicurezza arrivano con le nuove versioni. Un aggiornamento dal pannello porta alla versione corretta anche Astro, Vite e gli altri pacchetti su cui si appoggia.
- **Controlla le dipendenze:** `npm audit`, nella cartella del sito, cerca vulnerabilità note. Nel repository di Materialize lo fa anche GitHub ogni settimana (`.github/workflows/check.yml`), e Dependabot propone gli aggiornamenti.
- **Aggiorna Node.js e Caddy:** Materialize richiede Node 24 o superiore, in una versione ancora supportata. Su un VPS installato con lo script si aggiornano da soli, insieme alle correzioni di sicurezza del sistema; se il tuo è stato installato prima della versione 0.11, rilancia una volta il comando di installazione. Con Docker, ogni tanto lancia `docker compose pull && docker compose up -d`: l'immagine viene ricostruita ogni settimana.

Hai trovato una vulnerabilità in Materialize? [SECURITY.md](../SECURITY.md) spiega come segnalarla in privato.

## Cosa fa già Materialize

| Protezione                                                                                                                                        | Dove                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Password cifrate con scrypt                                                                                                                       | sempre                           |
| Pausa dopo 5 errori su un'email dallo stesso indirizzo, 20 da un indirizzo su qualsiasi email, 50 su un'email da ovunque; raddoppia fino a un'ora | sempre, salvata nel database     |
| Di nuovo la password per scaricare i backup, attivare i due passaggi, aggiungere o togliere una passkey                                           | sempre                           |
| Una password nuova chiude le altre sessioni e revoca i token e i link già mandati                                                                 | sempre                           |
| Verifica in due passaggi (app di autenticazione) e codici di riserva                                                                              | Il tuo profilo → Sicurezza       |
| Passkey (Face ID, Touch ID, Windows Hello, chiavi di sicurezza), legate all'indirizzo del sito                                                    | Il tuo profilo → Sicurezza       |
| Sessioni che scadono dopo 14 giorni di inattività, elenco dei dispositivi                                                                         | Il tuo profilo → Sicurezza       |
| Avvisi per email: tentativi falliti, cambi di indirizzo, verifica disattivata                                                                     | con l'email configurata          |
| Regole del browser (CSP) sul pannello: niente script estranei, dati inviati solo al proprio server                                                | sempre                           |
| Protezione CSRF, cookie di sessione `HttpOnly` e `SameSite`                                                                                       | sempre                           |
| Codice personalizzato solo dagli amministratori, a mano: non con un token né con l'AI                                                             | sempre                           |
| Script di statistica e marketing fermi fino al consenso del visitatore                                                                            | Impostazioni → Tracciamento      |
| Immagini ricaricate e riconvertite; indirizzi interni bloccati quando si importa un'immagine da un URL                                            | sempre                           |
| Pagine salvate ripulite prima di diventare HTML: niente script da tag, CSS, componenti o SVG                                                      | sempre                           |
| Webhook dei moduli solo verso indirizzi pubblici (`MATERIALIZE_PRIVATE_WEBHOOKS=1` per un servizio locale)                                        | sempre                           |
| Commenti dei visitatori: antispam senza CAPTCHA, approvazione prima di comparire, nessun IP salvato                                               | Impostazioni → Commenti          |
| Limite di dimensione delle richieste e dei messaggi dei moduli per indirizzo                                                                      | sempre                           |
| Database, backup e allegati leggibili solo dall'utente che fa girare il server                                                                    | sempre                           |
| Copie fuori dal server cifrate e legate al loro nome: una scambiata con un'altra viene rifiutata                                                  | Impostazioni → Backup            |
| Registro delle attività, conservato un anno                                                                                                       | Impostazioni → Registro attività |
| Backup giornalieri del database                                                                                                                   | Impostazioni → Backup            |
