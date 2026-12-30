# Newsletter

Materialize raccoglie gli iscritti dal sito e manda la newsletter con l'email che hai già configurato in **Impostazioni → Email**. Niente servizi esterni da collegare: gli iscritti restano nel tuo sito.

## Raccogliere iscritti

Nell'editor, dalla scheda **Aggiungi**, ci sono due sezioni pronte con l'iscrizione: **Invito → Newsletter** e **Footer → Con iscrizione**. Hanno un campo per l'email, la casella del consenso e il pulsante **Iscriviti**.

Qualsiasi modulo può diventare un modulo di iscrizione: selezionalo e nel pannello a destra, in **Modulo di contatto**, accendi **Iscrive alla newsletter**. Serve un campo di tipo Email; conviene una casella per il consenso alla privacy, obbligatoria.

- **Doppia conferma**: chi si iscrive riceve un'email con un link. Solo dopo averlo aperto diventa **attivo**; fino ad allora è **da confermare**. È quello che chiede il GDPR, e tiene fuori gli indirizzi scritti da altri o per sbaglio. Le iscrizioni non confermate spariscono dopo una settimana.
- **Antispam**: è lo stesso dei moduli, senza CAPTCHA.
- Le iscrizioni non finiscono in **Messaggi**: le trovi in **Newsletter → Iscritti**.

## Gli iscritti

In **Newsletter → Iscritti** vedi tutti, con i filtri **Attivi**, **Da confermare** e **Disiscritti**, e la ricerca.

- **Aggiungi**: scrivi un indirizzo e quella persona riceve l'email per confermare. Il consenso deve darlo lei.
- **Importa CSV**: per chi arriva da Mailchimp, Brevo o un foglio di calcolo. Materialize trova la colonna con l'email (e il nome, se c'è). Gli importati sono subito attivi, perché il consenso l'hanno dato lì; chi si era disiscritto qui resta fuori.
- **Esporta**: tutto l'elenco in CSV, quando vuoi.
- Il cestino accanto a un iscritto cancella i suoi dati: serve quando qualcuno chiede di essere dimenticato.

Aggiungere, importare, esportare ed eliminare sono riservati agli amministratori.

## Scrivere una newsletter

**Newsletter → Nuova newsletter** offre tre partenze:

- **Vuota**: scrivi da zero.
- **Da un articolo**: scegli un contenuto pubblicato. Il titolo diventa l'oggetto, il sommario l'anteprima, e dentro ci sono il testo e un link **Leggi sul sito →**.
- **Scritta dall'AI**: se l'AI è configurata, prepara una bozza dagli ultimi tre articoli, con la [voce del brand](09-ai-e-mcp.md#voce-del-brand) e un link a ciascuno. Usa solo i fatti degli articoli.

Poi scrivi l'**oggetto**, l'**anteprima** (la frase che molte app mostrano dopo l'oggetto) e il **testo**, con titoli, elenchi, grassetti, link e immagini. Si salva da sola.

## Provare e inviare

- **Invia una prova**: la newsletter arriva a te, o all'indirizzo che scrivi, con «[Prova]» davanti all'oggetto. Non conta nelle statistiche.
- **Invia ora** (a mano dal pannello, mai con un token né con l'AI): parte per tutti gli iscritti attivi, una email alla volta, così il servizio di posta non la blocca. Una volta partita non si modifica più.
- **Programma**: scegli giorno e ora, come per una pagina. Parte per chi è iscritto in quel momento. Se il server è spento a quell'ora, parte appena riparte; se si ferma a metà invio, riprende da dove era.

In fondo a ogni email ci sono il link per **disiscriversi** e i dati del mittente, che un amministratore scrive una volta in **Newsletter → Impostazioni** (blocco **Mittente**): in molti paesi la legge chiede nome e indirizzo di chi invia. Le app di posta come Gmail mostrano anche il loro pulsante «Annulla iscrizione», che funziona con un clic.

## Le statistiche

Per ogni newsletter inviata vedi quante email sono partite, la percentuale di **aperture** e di **clic** e quante persone si sono disiscritte.

- Le aperture si contano con un'immagine invisibile: sono una stima, perché alcune app bloccano le immagini e altre le aprono da sole.
- I clic passano dal sito, che poi porta all'indirizzo vero. I link sono firmati: nessuno può usarli per mandare le persone altrove.
- Le statistiche si spengono in **Newsletter → Iscritti → Impostazioni**. Se le tieni accese, scrivilo nell'informativa privacy del sito.
