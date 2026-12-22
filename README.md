# InTruth

**🌐 [Italiano](#italiano) · [English](#english)**

> beta aperta! nessuna API key necessaria, la trovi qui / beta open! no API key needed, find it @ https://intruth-beta.vercel.app/ :-3

<img width="400" height="225" alt="InTruth" src="https://github.com/user-attachments/assets/a0a8fba9-c28f-473c-866d-84951a9b548e" />

---

## Italiano

ciao a tutti!

InTruth è un **fact-checker in tempo reale** per dibattiti live, discorsi, interviste, conferenze stampa ed eventi politici. Ascolta l'audio della scheda attiva del browser, individua le affermazioni fattuali mentre vengono pronunciate e fornisce verdetti immediati basati su evidenze, usando l'analisi di un modello linguistico e la ricerca sul web. La maggior parte dei fact-check ufficiali esce giorni dopo il dibattito — qui puoi valutare le affermazioni **mentre** vengono fatte.

Fa parte di un progetto di ricerca più ampio che studia come l'inganno nel discorso politico sia prosodicamente / linguisticamente diverso dall'inganno in altri contesti (parlato letto / preparato), quindi… ci sarà altro in arrivo!

### Novità principali

- **Trascrizione on-device con Whisper (WebGPU)** — la trascrizione ora gira interamente nel tuo browser tramite Whisper (ONNX) su WebGPU, con Transformers.js. Niente servizi cloud di speech-to-text, niente chiave STT. (Deepgram è stato rimosso.)
- **Tre modalità per usare il modello** — la tua **API key Anthropic**, il tuo **abbonamento Claude** tramite Claude Code, oppure il tuo **abbonamento ChatGPT** tramite Codex CLI. Le due subscription usano il bridge locale `warm-bridge.js`.
- **Supporto multilingua** — funziona su dibattiti in una qualunque delle lingue selezionabili; interfaccia dell'overlay ed export localizzati in italiano/inglese.

### Come funziona

1. l'audio della scheda attiva viene catturato (`tabCapture`)
2. l'audio viene trascritto **localmente** con Whisper (WebGPU → fallback CPU)
3. dal parlato vengono estratte le affermazioni fattuali *check-worthy*
4. ogni affermazione viene valutata in due passate: una **veloce** (dalla conoscenza del modello, mostra subito una card "in verifica…") e una **verificata** che ricontrolla l'affermazione contro fonti web
5. verdetti, spiegazioni e fonti compaiono nell'overlay mentre il dibattito è ancora in corso

**Pipeline audio:** `tabCapture` → `AudioWorklet` (`pcm-worklet.js`, sostituisce il deprecato ScriptProcessorNode) → VAD a energia con finestra scorrevole (max 30 s) → testo interim/finale in streaming. L'audio del video continua a sentirsi normalmente.

### Funzionalità

- **Rilevamento affermazioni in tempo reale**: monitora il parlato della scheda attiva e individua affermazioni fattuali verificabili mentre vengono fatte.
- **Valutazione in tempo reale**: analizza la veridicità con un modello linguistico e fonti esterne, assegnando uno di questi verdetti:
  - **TRUE** (Vero)
  - **SUBSTANTIALLY TRUE** (Sostanzialmente vero)
  - **FALSE** (Falso)
  - **MISLEADING** (Fuorviante)
  - **UNVERIFIABLE** (Non verificabile)
  con un livello di confidenza **HIGH / MEDIUM / LOW**.
- **Attribuzione degli speaker**: nessuna diarizzazione dall'audio; i nomi vengono dedotti dal titolo del video, confermati/modificati da te tramite l'editor nell'overlay, e Claude attribuisce le affermazioni al partecipante corretto dal contesto (linguaggio in prima persona, contenuti di policy, riferimenti incrociati).
- **Analisi del contesto**: usa la conversazione circostante e il contesto dell'evento per migliorare l'identificazione e ridurre i falsi positivi; tiene conto della **data di registrazione** per valutare le affermazioni con le informazioni disponibili all'epoca.
- **"Speaker conviction"**: analisi lessicale (hedging, certezza, filler, prima persona, velocità di eloquio…) mostrata per ogni affermazione.
- **Overlay regolabile**: pannello ancorato a destra a tutta altezza, con maniglia per ridimensionare la larghezza (persistente) e modalità **flottante** trascinabile dalla header con posizione salvata tra le sessioni.
- **Export della sessione**: un pulsante genera un report **HTML autoconsistente** (`factcheck-report.html`, stampabile in PDF) con riepilogo dei conteggi e card per speaker (verdetto, confidenza, timestamp, fonti). Localizzato.

### Modello e chiavi

Nel popup puoi scegliere il provider. Per Anthropic/Claude Code restano disponibili **Haiku**, **Sonnet** e **Opus**; il provider ChatGPT usa sempre **GPT-5.6 Luna con reasoning disattivato**:

- **API key Anthropic** (default): incolli la tua chiave `sk-ant-…` nel popup; la richiesta va direttamente a `api.anthropic.com`.
- **Abbonamento Claude Code**: abiliti il bridge locale e scegli *Claude Code*; nessuna API key viene richiesta.
- **Abbonamento ChatGPT**: abiliti il bridge locale e scegli *ChatGPT — Codex CLI*; il bridge esegue `codex exec` one-shot con `gpt-5.6-luna`, `model_reasoning_effort=none` e la tua autenticazione ChatGPT.

### Bridge locale (Claude Code o ChatGPT/Codex)

`bridge/warm-bridge.js` è un adapter HTTP locale. Può invocare una CLI Windows nativa in modalità one-shot:

- **Claude Code**: `claude -p`, usando l'abbonamento Claude;
- **ChatGPT/Codex**: `codex exec`, usando il login ChatGPT. Questo percorso è fissato a **GPT-5.6 Luna**, `model_reasoning_effort=none`, sessione `--ephemeral`; la ricerca web è disattivata nel pass veloce e `live` nel pass grounded.

**Windows (PowerShell, una tantum):**

```powershell
npm install -g @openai/codex@latest
codex.cmd login
codex.cmd login status   # deve mostrare: Logged in using ChatGPT
```

Installa/autentica analogamente Claude Code soltanto se vuoi usare anche quel provider. Poi, dalla root del progetto, avvia il bridge in un terminale Windows che resti aperto:

```powershell
node .\bridge\warm-bridge.js
```

Nel popup abilita il bridge locale: **ChatGPT — Codex CLI è il provider predefinito**; Claude Code resta opzionale. Il bridge non parte automaticamente insieme all'estensione. Codex CLI **0.147.0 o successiva** è consigliata.

**Override opzionali:** `BRIDGE_PORT` (8787), `BRIDGE_HOST` (127.0.0.1), `REQ_TIMEOUT` (120000 ms), `MAX_INFLIGHT` (2), `CLAUDE_BIN`, `CODEX_BIN`. Stato: `GET /health`.

> Le subscription mantengono i propri limiti e quote. `--ephemeral` evita di salvare la sessione Codex sul computer, ma transcript e prompt vengono comunque inviati rispettivamente ad Anthropic o OpenAI: il bridge è locale, il modello non è on-device.

### Lingue

16 lingue selezionabili nel popup: `en, es, fr, de, it, pt, nl, hi, ja, zh, ar, ko, ru, pl, sv, tr`. La scelta guida la trascrizione di Whisper e la lingua in cui vengono scritti affermazioni e spiegazioni. L'interfaccia dell'overlay e l'export sono localizzati in **italiano/inglese** in automatico in base a `navigator.language`.

Modelli di trascrizione Whisper selezionabili: **tiny** (più veloce, meno accurato), **base** (bilanciato, consigliato), **small** (più accurato, più pesante). Al primo avvio il modello viene scaricato da HuggingFace e poi resta in cache.

### Cos'è "check-worthy"?

Affermazioni verificabili in questo contesto sono:
- affermazioni fattuali specifiche
- statistiche e dati numerici
- eventi storici
- azioni e politiche di governo
- affermazioni scientifiche e mediche
- fatti documentati e registri pubblici

es.
- "l'inflazione ha toccato il 9,1% nel 2022."
- "la legge è passata al Senato nel 2021."
- "il tasso di disoccupazione è attualmente sotto il 5%."

**NON** lo sono:
- opinioni
- previsioni / promesse future
- domande retoriche
- giudizi di valore
- descrizioni soggettive

es.
- "questa politica distruggerà l'economia."
- "ho il piano migliore."
- "se vince il mio avversario, sarà un disastro."

### Come si usa

1. apri un video, una diretta, un dibattito, un'intervista o un discorso
2. avvia l'estensione e assegna gli speaker con un click
3. l'audio della scheda attiva viene catturato
4. il parlato viene trascritto (localmente)
5. vengono estratte le affermazioni fattuali check-worthy
6. le affermazioni vengono valutate contro fonti autorevoli
7. verdetti e spiegazioni vengono mostrati!

### Privacy

Fornisci tu le tue credenziali: non ho accesso ad esse. La trascrizione avviene **localmente** nel browser (Whisper), ma il fact-check non è on-device: transcript, titolo e contesto vengono inviati ad **Anthropic** con API/Claude Code oppure a **OpenAI** con ChatGPT/Codex. Il bridge e le credenziali restano locali; l'inferenza avviene sui server del provider. Vedi la privacy policy sul web store per i dettagli completi.

### Permessi

- **tabCapture**: cattura l'audio della scheda attiva dopo che avvii esplicitamente una sessione di fact-checking.
- **activeTab**: interagisce con la scheda selezionata.
- **storage**: salva **localmente** preferenze e configurazione (chiave, modello, lingua, dimensioni/posizione del pannello).
- **offscreen**: supporta l'elaborazione audio in background e la trascrizione Whisper.

Host permissions: `api.anthropic.com` (API Claude), `huggingface.co` / `*.hf.co` (download dei modelli Whisper), Google Fonts, e `127.0.0.1:8787` / `localhost:8787` (bridge locale). La CSP abilita `wasm-unsafe-eval` per il runtime ONNX.

> Nota: il grounding usa la ricerca web nativa del provider: `WebSearch` con Claude Code, `web_search="live"` con Codex, oppure il tool server `web_search` dell'API Anthropic. Non serve alcuna chiave Serper/SerpAPI.

### Limitazioni e avvertenze

Il fact-checking è per natura imperfetto! I verdetti generati possono a volte essere errati, incompleti o basati su informazioni non aggiornate. Se hai dubbi su qualcosa, valutalo in modo indipendente e consulta le fonti originali. Questa estensione è uno **strumento informativo**, NON un'autorità definitiva!

### Requisiti

- Chrome Manifest V3 / browser Chromium moderno con supporto **WebGPU**
- chiave API Anthropic **oppure** Claude Code/Codex CLI + `warm-bridge.js` per un abbonamento Claude/ChatGPT

### Licenza

vedi la tab della licenza.

---

## English

hi everyone!

InTruth is a **real-time fact-checker** for live debates, speeches, interviews, press conferences, and political events. It listens to audio from the active browser tab, identifies factual claims as they are made, and provides instant evidence-based verdicts using AI analysis and web research. Most fact-checking docs come out days after debates — now you can evaluate claims **as they're made**.

This is part of a bigger research project assessing how deception in political speech is prosodically / linguistically different than deception in other contexts (rehearsed / read speech), so more to come!

### What's new

- **On-device Whisper transcription (WebGPU)** — transcription now runs entirely in your browser via Whisper (ONNX) on WebGPU, using Transformers.js. No cloud speech-to-text, no STT key. (Deepgram was removed.)
- **Three ways to run the model** — your own **Anthropic API key**, your **Claude subscription** through Claude Code, or your **ChatGPT subscription** through Codex CLI. Both subscription modes use the local `warm-bridge.js` adapter.
- **Multilingual support** — works on debates in any of the selectable languages; the overlay UI and export are localized in English/Italian.

### How it works

1. audio from the active tab is captured (`tabCapture`)
2. audio is transcribed **locally** with Whisper (WebGPU → CPU fallback)
3. check-worthy factual claims are extracted from the speech
4. each claim is evaluated in two passes: a **fast** pass (from the model's own knowledge, shows a "verifying…" card immediately) and a **grounded** pass that re-checks the claim against web sources
5. verdicts, explanations, and sources appear in the overlay while the debate is still in progress

**Audio pipeline:** `tabCapture` → `AudioWorklet` (`pcm-worklet.js`, replacing the deprecated ScriptProcessorNode) → energy-based VAD with a sliding window (30 s max) → streaming interim/final text. The video's audio keeps playing normally.

### Features

- **Live claim detection**: continuously monitors speech from the active tab and identifies check-worthy factual claims in real time.
- **Live claim evaluation**: analyzes veracity with a large language model plus external sources, assigning one of:
  - **TRUE**
  - **SUBSTANTIALLY TRUE**
  - **FALSE**
  - **MISLEADING**
  - **UNVERIFIABLE**
  with a **HIGH / MEDIUM / LOW** confidence level.
- **Speaker attribution**: no audio diarization; names are inferred from the video title, confirmed/edited by you via the overlay's speaker editor, and Claude attributes claims to the correct participant from context (first-person language, policy content, cross-references).
- **Context analysis**: uses surrounding conversation and event context to improve claim identification and reduce false positives; it also accounts for the **recording date**, evaluating claims against what was known at the time.
- **Speaker conviction**: lexical analysis (hedging, certainty, filler, first-person, speech rate…) surfaced per claim.
- **Adjustable overlay**: a right-anchored, full-height panel with a resize handle for width (persisted), plus a **floating** mode you drag from the header, with its position saved across sessions.
- **Session export**: one button generates a **self-contained HTML report** (`factcheck-report.html`, printable to PDF) with a summary count and per-speaker cards (verdict, confidence, timestamp, sources). Localized.

### Model & keys

In the popup you choose the provider. Anthropic/Claude Code can use **Haiku**, **Sonnet**, or **Opus**; the ChatGPT provider is pinned to **GPT-5.6 Luna with reasoning disabled**:

- **Anthropic API key** (default): paste your `sk-ant-…` key in the popup; the request goes straight to `api.anthropic.com`.
- **Claude Code subscription**: enable the local bridge and select *Claude Code*; no API key is required.
- **ChatGPT subscription**: enable the local bridge and select *ChatGPT — Codex CLI*; the bridge runs one-shot `codex exec` with `gpt-5.6-luna`, `model_reasoning_effort=none`, and your ChatGPT login.

### Local bridge (Claude Code or ChatGPT/Codex)

`bridge/warm-bridge.js` is a local HTTP adapter. It can invoke either native Windows CLI in one-shot mode:

- **Claude Code**: `claude -p`, using a Claude subscription;
- **ChatGPT/Codex**: `codex exec`, using the ChatGPT login. This path is pinned to **GPT-5.6 Luna**, `model_reasoning_effort=none`, and an `--ephemeral` session; web search is disabled for the fast pass and set to `live` for the grounded pass.

**Windows setup (PowerShell, once):**

```powershell
npm install -g @openai/codex@latest
codex.cmd login
codex.cmd login status   # must show: Logged in using ChatGPT
```

Install/authenticate Claude Code only if you also want that provider. Then start the bridge from the repository root in a Windows terminal that remains open:

```powershell
node .\bridge\warm-bridge.js
```

**ChatGPT — Codex CLI is the default local provider** in the popup; Claude Code remains optional. The bridge does not start automatically with the extension. Codex CLI **0.147.0 or newer** is recommended.

**Optional overrides:** `BRIDGE_PORT` (8787), `BRIDGE_HOST` (127.0.0.1), `REQ_TIMEOUT` (120000 ms), `MAX_INFLIGHT` (2), `CLAUDE_BIN`, and `CODEX_BIN`. Status: `GET /health`.

> Subscription limits and quotas still apply. `--ephemeral` prevents saving the Codex session locally, but transcript and prompts are still sent to Anthropic or OpenAI respectively: the adapter is local; the model is not on-device.

### Languages

16 selectable languages in the popup: `en, es, fr, de, it, pt, nl, hi, ja, zh, ar, ko, ru, pl, sv, tr`. The choice drives Whisper's transcription and the language claims/explanations are written in. The overlay UI and export are localized in **English/Italian** automatically based on `navigator.language`.

Selectable Whisper transcription models: **tiny** (fastest, least accurate), **base** (balanced, recommended), **small** (most accurate, heavier). On first run the model is downloaded from HuggingFace and then cached.

### What's check-worthy?

Check-worthy claims in this context are:
- specific factual statements
- statistics and numerical claims
- historical events
- government actions and policies
- scientific and medical claims
- public records and documented events

i.e.
- "inflation peaked at 9.1% in 2022."
- "the bill passed the Senate in 2021."
- "the unemployment rate is currently below 5%."

**NOT:**
- opinions
- predictions / future promises
- rhetorical questions
- value judgments
- subjective descriptions

i.e.
- "this policy will destroy the economy."
- "I have the best plan."
- "if my opponent wins, disaster will follow."

### How to use InTruth

1. open a video, livestream, debate, interview, or speech
2. start the extension and assign speakers with the press of a button
3. audio from the active tab is captured
4. speech is transcribed (locally)
5. check-worthy factual claims are extracted
6. claims are evaluated against authoritative sources
7. verdicts and explanations are displayed!

### Privacy

You provide your own credentials — I have no access to them. Transcription happens **locally** in your browser (Whisper), but fact-checking is not on-device: transcript, title, and context are sent to **Anthropic** through the API/Claude Code or to **OpenAI** through ChatGPT/Codex. The adapter and credentials remain local; inference runs on the provider's servers. See the web-store privacy policy for full details.

### Permissions

- **tabCapture**: extracts audio from the active tab after you explicitly start a fact-checking session.
- **activeTab**: interacts with the currently selected tab.
- **storage**: stores preferences and configuration **locally** (key, model, language, panel size/position).
- **offscreen**: supports background audio processing and Whisper transcription.

Host permissions: `api.anthropic.com` (Claude API), `huggingface.co` / `*.hf.co` (Whisper model downloads), Google Fonts, and `127.0.0.1:8787` / `localhost:8787` (local bridge). The CSP enables `wasm-unsafe-eval` for the ONNX runtime.

> Note: grounding uses the selected provider's native web search: `WebSearch` with Claude Code, `web_search="live"` with Codex, or Anthropic API's server-side `web_search` tool. No Serper/SerpAPI key is required.

### Limitations and warnings

Fact-checking is inherently imperfect! Generated verdicts may occasionally be incorrect, incomplete, or based on outdated information. If you're unsure about something, independently evaluate it and consult original sources. This extension is an **informational tool** and NOT a definitive authority!

### Requirements

- Chrome Manifest V3 / modern Chromium-based browser with **WebGPU** support
- user-provided Anthropic API key **or** Claude Code/Codex CLI + `warm-bridge.js` for a Claude/ChatGPT subscription

### License

view license tab.
