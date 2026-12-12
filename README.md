# Reconnotes

Basic note view
<img width="1470" height="923" alt="image" src="https://github.com/user-attachments/assets/74e9da7a-a544-4fa3-847f-84e23d2d96ab" />

Working on a project with MCP
<img width="2940" height="1846" alt="image" src="https://github.com/user-attachments/assets/42031062-280c-482f-8de9-fb657f649051" />

Offline-first notes for **iPhone, iPad and the web**, with **Apple Pencil** drawing, a
**self-hosted Linux server** for sync and backups, and AI that can run entirely on your own
hardware (Ollama, Whisper, Tesseract) – or Claude, if you'd like. It reads handwriting, photos of
pages and recordings, imports web pages, recipes and manuals, and answers questions from your notes.

It's built for one person's daily notes, and anyone can run it.

- **Always works offline.** Every note lives on the device first. When the device reaches your
  server, it syncs automatically.
- **No lost edits.** If you edit the same note on your iPhone and iPad while offline, both
  sets of changes are kept when they sync. Notes are CRDTs ([Yjs](https://yjs.dev)), so merging
  never throws work away. That includes ink: strokes drawn on two devices are merged stroke by
  stroke.
- **Folders inside folders.** Drag and drop to nest and reorder them. Each folder can sort by
  manual order, title, date created or date edited.
- **Apple Pencil.** Pressure-sensitive pen, pencil, marker and highlighter. Eraser that removes
  whole strokes or pixels. Lasso to select, move, recolour or delete ink. Palm rejection (once a
  Pencil is used, fingers scroll). Pencil **double-tap** follows your iPad setting (switch to
  eraser, previous tool, or palette). **Squeeze** on Apple Pencil Pro opens a palette with
  undo/redo, tools, colours and sizes. The Pencil can start a drawing anywhere in a note, or you
  can use iPadOS Scribble instead.
- **Typing.** Title, Heading, Subheading, Body and Monospaced styles; bold, italic, underline,
  strikethrough, text colours and a highlighter; bulleted and numbered lists, and block quotes.
- **To-dos and checklists.** A *to-do list* (square boxes; type `[ ] ` to start one) holds tasks –
  they show in *Tasks*, *Due* and reminders. A *checklist* (round checks) is a list you tick
  through – shopping, packing, a recipe's ingredients – and never counts as tasks; *Uncheck all*
  makes it ready to use again.
- **Pictures, screenshots, audio and files.** Paste, drag in, pick from Photos or Files, take a
  photo, or record audio. Attachments are stored offline and uploaded later.
- **Undo** is always one tap away, in the toolbar and in the drawing tools. Text and ink share one
  undo history.
- **Search everything.** One search covers typed text, handwriting (recognised automatically),
  text in images, screenshots and charts, PDFs, and audio transcripts. Search works offline too,
  forgives typos, and – with an embedding model – also finds notes **by meaning** ("safety
  equipment" finds "safety glasses"). *Find* in a note (⌘F) highlights matches inside handwriting,
  pictures and transcripts, and can replace text.
- **Organise and connect.** `#tags` (with a Tags section in the sidebar), `[[links]]` between notes
  with *Linked from* at the bottom of each, templates (*Save as template*, then *New from template*),
  version history to look back at or restore any earlier state, and pinned notes.
- **Read-only notes and folders.** Lock a note or a whole folder so you can't change it by
  accident: the editing toolbar goes away until you switch it off again in the ⋯ menu.
- **Import from the web.** Paste a link: an article, guide or manual becomes a note with its
  headings, lists, tables, code and pictures – or a whole multi-page guide becomes a folder of notes.
  A PDF manual can be split at its chapters, with a *Contents* note linking them. *Check for
  updates* fetches the page again later and brings the note up to date. Rule numbers in a manual
  ("G301") are searchable and linkable.
- **Import documents.** *Import › Documents*: Word, Excel, PowerPoint, OpenDocument, PDF, RTF, HTML,
  CSV and text files become notes you can edit – headings, lists, tables, links and pictures kept; a
  spreadsheet as tables, a presentation a section per slide. With LibreOffice on the server, older
  Office files (.doc, .xls, .ppt) and Apple's Pages, Numbers and Keynote too. Anything else is kept as
  a file you can open.
- **Import photos of pages.** Take or pick photos and say what they are – or let *Auto* work it out:
  a **recipe** (a meal-kit card, a cookbook page, the back of a box), **handwriting**, a **printed
  page** (book, magazine, newspaper), **directions** (a trail guide, instructions), or just a
  **general note**. Photos taken sideways or upside down are turned the right way up. On the iPhone
  and iPad, Apple's text recognition reads them on the device; from a browser, the server reads the
  print with Tesseract and checks small print like fractions with your vision model.
- **Recipes and cook mode.** Recipes (from photos or web pages) are set out with servings, times,
  ingredients to tick off and numbered steps; amounts for a different number of people, equipment
  and pantry items go into notes. **Cook mode** shows every step as a tile with its ingredients, or
  one step at a time, big, with the screen kept on.
- **Share folders with others.** Give someone a read-only link to a folder (*⋯ › Share folder…*):
  they see everything in it – notes, pictures, recordings, files – always up to date, with cook mode
  on recipes. Each person gets their own link, with an optional passcode, and shared links are
  served on a separate port that exposes nothing else of your server. See
  [`docs/setup/Sharing folders.md`](docs/setup/Sharing%20folders.md).
- **AI.** *Convert to text* turns a drawing (or just the writing you lasso) into clean typed text.
  *Compile* turns a whole note, handwriting and typing, into a tidy new document. *Summarise*,
  *Extract to-dos* and *Clean up wording* work on any note. *Ask your notes* (or *Ask about this
  note*, or *Ask this folder*) answers from your own notes as it's written, with sources that open
  at the passage it used, and follow-up questions. On a computer or iPad the chat sits beside the note
  (drag its edge to resize) and stays open as you move between notes; on iPhone, swipe in from the
  right edge. *Chats* in the sidebar lists every chat – about all your notes, a folder or a note –
  to carry on any of them. Switch a note's chat to *Edit* and tell it what to change – "make the
  groceries a checklist", "put these steps in order" – and it changes the note; *Revert* puts back
  exactly what it changed. Under each note, *Related notes* are found by meaning.
- **AI that gets better at your words.** Names and terms you list (*Settings › Handwriting &
  speech › Your words*) are spelled right in handwriting and transcripts, and a word you correct
  after a job is remembered for next time. Uncertain words are marked for you to check.
- **AI that keeps working.** Each AI task has its own list of agents: if one fails, the next takes
  over. A health check shows which agents and models are reachable and what's loaded on the GPU
  (one card or several), a test bench compares models on your own samples, and a monthly spending
  cap guards a Claude API key.
- **Meetings.** *New meeting* (the people icon above the note list) makes a meeting note and starts
  recording; when you stop, you get a summary, decisions and action items with due dates (and the next
  meeting, when one was agreed), each point linked to where it was said in the recording. With the speaker service, the transcript is
  told apart by voice, and voices you've named are recognised in later meetings.
- **Every day and week.** *Tasks* lists every to-do in every note. Your dated to-dos can appear in Apple or
  Google Calendar (*Settings › Calendar & weekly digest*), and a weekly digest note sums up the
  week.
- **Jobs.** Every AI request and processing step is a job in one queue on the server (one at a
  time, so a local GPU isn't overloaded). *Jobs* in the sidebar shows what's running and for how
  long, which model is working on it, what's waiting and what finished – with links to the
  results and full error messages. Cancel, pause, run next, retry, remove a result, or redo a
  job with extra instructions ("it's a shopping list", "keep my bullet points") to replace its
  result. Jobs finish even if you close the app: the server writes the results into the note.
- **Notifications.** *Settings › Notifications*: a notification when a job you started finishes
  or fails, even with the app closed. With a paid Apple developer account your server sends them
  straight through Apple, like any other app's (see *Notifications from your server* below);
  otherwise through the free [ntfy](https://ntfy.sh) app, the Home Assistant companion app, or a
  webhook. Tapping one opens the note (or the answer, for *Ask your notes*).
- **Backups you can restore.** Scheduled snapshots, plus a plain Markdown copy of every note.
  *Settings › Backups* shows what changed since each backup and restores one note or everything;
  each note's current state goes into its version history first. Once a month the server reads
  its newest backup back as a restore would (*Check it restores* does it now) and says if anything
  is wrong. An *offsite copy* of each backup
  can go to another disk or S3-compatible storage (Backblaze B2, Wasabi, R2…), encrypted if you
  like.
- **Never locked in.** *Settings › Export & import*: every note as Markdown in its folders, with
  pictures, files and drawings, in one zip. It imports Markdown or zips back, including from
  Obsidian, Bear and Notion, with folders, checklists, tables and `[[links]]` – and documents, as above.
- **Hand a note to an AI.** *⋯ › Copy as Markdown* puts the whole note on the clipboard, with the
  text read from its handwriting, pictures and recordings written in, ready to paste into Claude or
  any chat. *⋯ › Export Markdown* brings the pictures, drawings and files along: on iPhone and iPad
  the share sheet sends the note and each picture straight to the Claude app (or Files, AirDrop…);
  on a computer you get a zip of the note and its files, to drag into a chat.
- **AI apps read your notes (MCP).** Connect Claude Code, Claude Desktop or any MCP app in *Settings ›
  AI agents*: it can list, search and read your notes – pictures and drawings as images – while it
  works, with nothing to paste. Each app has its own key that sees only the folders you choose
  (never password-protected ones). Mark a to-do **Ready for AI** (the robot beside it) and the app can
  claim it, work on it and report back in the note – done, dropped or a question for you – with a
  version saved first and a notification when it's done. Or give a to-do to **your own AI** on the server, which
  does it in the background the same way. Connected apps can ask your AI about your notes and hand it routine
  work, so it costs them none of their tokens. See
  [`docs/setup/AI apps (MCP).md`](docs/setup/AI%20apps%20(MCP).md).
- **A workspace for your code, with Claude connected to your notes.** *Workspace* in the sidebar puts a
  project's files (browse, find, edit), terminal tabs that keep running (tmux), git's changes and
  pull request, and the project's notes on one screen, on a computer, iPad or phone. Claude in a
  project gets your notes about it as each session starts, keeps a memory note of what it learned,
  and can work on the project's to-dos. "To Claude" hands it a file, the lines you selected or a
  note. It works through a terminal on the server, which is off until you switch it on, has its own password and opens only
  over HTTPS. See [`docs/setup/Workspace.md`](docs/setup/Workspace.md).
- **3D models.** Describe something ("a phone stand, 80 mm wide") and your AI on the server designs
  it with [Sculta](https://github.com/wrong-nebula/sculta): a model in the note to turn round, change
  by describing the change, go back to any version of, and download as STL/3MF (printing) or STEP
  (CAD). Sculta installs and updates itself safely: *Settings › Add-ons*. See
  [`docs/setup/3D models.md`](docs/setup/3D%20models.md).
- **A key per device.** *Settings › Devices*: give each device its own key and switch a lost one
  off on its own. Setup links connect a new device in one tap.
- **Quick and versatile.** ⌘K runs any command or opens any note. You can select several notes, or
  swipe a note for Move, Pin or Delete, and Undo is offered after each. Notes can have tables,
  due dates with a time for the reminder (`!friday 3pm`), repeating ones (`!every monday`) and a
  calendar. Folders can be *kept offline*, and a single
  note can be shared as a **read-only link**. Saved searches can be pinned to the sidebar as
  smart folders, and folders can have a password (opened with Face ID in the app).
- **iPhone and iPad extras.** Scan documents with the camera, and add notes from the Home Screen or
  Lock Screen widget or from Siri and Shortcuts. Tap your handwriting to hear what was being said
  while you wrote it.

```
┌──────────────┐  ┌──────────────┐  ┌──────────────┐
│  iPhone app  │  │   iPad app   │  │ Web browser  │   each keeps a full local copy
│ (IndexedDB)  │  │ (IndexedDB)  │  │ (IndexedDB)  │   in IndexedDB and works offline
└──────┬───────┘  └──────┬───────┘  └──────┬───────┘
       │  Yjs updates over one WebSocket, when online
       └─────────────────┼─────────────────┘
                ┌────────▼─────────┐        ┌──────────────────────┐
                │ Reconnotes server│───────▶│ Claude API (optional)│
                │  (your Linux box)│        └──────────────────────┘
                │  SQLite + files  │        ┌──────────────────────┐
                │  search, backups │───────▶│ Ollama (optional)    │
                └──────────────────┘        └──────────────────────┘
```

## Repository layout

| Path | What it is |
| --- | --- |
| `packages/core` | Shared data model: folder tree, notes, ink, text/Markdown extraction (used by the server and the app) |
| `apps/server` | The self-hosted sync, backup, search and AI server (Node.js, SQLite) |
| `apps/web` | The app (React + TipTap). Runs in a browser, installs as a PWA, and is wrapped for iOS |
| `apps/web/ios` | The native iOS/iPadOS project (Capacitor), including the Apple Pencil side-button bridge |
| `deploy/` | systemd unit, the speaker-label service (`diarize.py`) and the GPU memory monitor (`gpu-stats.py`) |
| `docs/setup` | Step-by-step setup guides (also added to the app as notes on first start) |
| `docs/ARCHITECTURE.md` | How sync, conflict handling, ink, search and AI work |

## Quick start (development)

```bash
npm install
npm test                       # unit + integration tests

# terminal 1: the server
export RECON_TOKEN=$(npx tsx apps/server/src/index.ts gen-token)
echo "token: $RECON_TOKEN"
npm run dev:server             # http://localhost:8787

# terminal 2: the app
npm run dev:web                # http://localhost:5173
```

Open the app, go to **Settings**, enter `http://<your-machine>:8787` and the token, then press
**Save & connect**. Without a server, everything works and stays on that device.

## Running the server on Linux

Step-by-step setup guides (installing, connecting devices, HTTPS with a private certificate or
with your own domain via Cloudflare + pfSense + HAProxy, AI agents, backups) are in
[`docs/setup`](docs/setup). They also come with the server: on first start they're added as notes
in a **Reconnotes Setup** folder (each once; edit or delete them freely – an edited guide keeps your text, and a newer version arrives beside it).

You need Node.js 20 or newer (or Docker). Without Docker, also install `ffmpeg` if you'll transcribe
recordings with a Wyoming (Home Assistant) Whisper server, and `tesseract-ocr` to read photos of
printed pages imported from a browser: `sudo apt update && sudo apt install ffmpeg tesseract-ocr`.
(The Docker image already has both.) To import older Office files (.doc, .xls, .ppt) and Pages,
Numbers and Keynote files as notes, also install LibreOffice without its desktop parts:
`sudo apt install libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui` – the
server finds `soffice` by itself (or set `RECON_SOFFICE` to its path). Without it those still come in:
Pages, Numbers and Keynote as their preview, the rest as files.

### Option A: Docker

```bash
cp apps/server/.env.example .env      # set RECON_TOKEN (and the AI options you want)
docker compose up -d
```

The image also serves the web app, so `http://your-server:8787` is the app itself. (The terminal
and the workspace need option B: a container can't log in to its own machine.)

### Option B: systemd

```bash
npm ci && npm run build
sudo useradd --system --home /var/lib/reconnotes --create-home reconnotes
sudo mkdir -p /opt/reconnotes && sudo cp -r . /opt/reconnotes
sudo cp apps/server/.env.example /etc/reconnotes.env && sudo nano /etc/reconnotes.env
sudo cp deploy/reconnotes.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now reconnotes
```

### The terminal and workspace (optional)

On a systemd install (option B), with HTTPS set up (below), run one command:

```bash
sudo node /opt/reconnotes/apps/server/dist/index.js terminal-setup yourname   # or: sudo reconnotes-server terminal-setup yourname
```

It asks before each step. It makes the user if needed, installs the SSH server, sets the terminal's
password, installs tmux, git, `gh` and Claude Code, and restarts Reconnotes. Then open **Workspace**
in the sidebar. Until everything is ready, it shows a checklist of what's left, with the command for
each item. Details:
[`docs/setup/Terminal in the app.md`](docs/setup/Terminal%20in%20the%20app.md).

### Reaching the server from your phone

Use HTTPS anywhere outside your home network. The easiest options:

- **Tailscale** (recommended): install it on the server and your devices, then use
  `https://<machine>.<tailnet>.ts.net` (`tailscale serve 8787`).
- Or put it behind a reverse proxy such as Caddy:
  `notes.example.com { reverse_proxy localhost:8787 }`.

On your home LAN, plain `http://192.168.x.x:8787` also works.

#### HTTPS over WireGuard (or any private address)

Public certificate authorities won't issue certificates for private addresses like `10.8.0.1`,
so the server can make its own: a private certificate authority (CA) that only your devices trust.

```bash
cd /opt/reconnotes/apps/server
sudo node dist/index.js https-setup   # finds the server's data folder; every address of this machine, WireGuard's first
#   or name them:  … https-setup 10.8.0.1 notes.home
sudo systemctl restart reconnotes      # now also https on port 8443
```

Then, once per device:

1. Open `http://<address>:8787/ca.crt` in Safari and allow the download.
2. *Settings › General › VPN & Device Management ›* **Reconnotes private CA** *› Install*, then
   *Settings › General › About › Certificate Trust Settings* › turn on **Reconnotes private CA**. (Mac: open it in Keychain Access ›
   Trust › Always Trust.)
3. In Reconnotes › Settings, change the server address to `https://<address>:8443`.

The certificate lasts 825 days (Apple's limit). Run `https-setup` again to renew it or add an
address; devices keep trusting the same CA. Keep `/var/lib/reconnotes/tls/ca.key` private: whoever
has it can make certificates your devices trust. Have a domain of your own? Point a name at the
WireGuard address and get a Let's Encrypt certificate by DNS challenge (e.g. Caddy with a DNS
plugin), then set `RECON_TLS_CERT` / `RECON_TLS_KEY` – nothing to install on devices.

### Server commands

```bash
node apps/server/dist/index.js serve      # default
node apps/server/dist/index.js backup     # write a backup now (and its offsite copy)
RECON_BACKUP_PASSPHRASE=… node apps/server/dist/index.js decrypt <folder>  # open an encrypted offsite copy
node apps/server/dist/index.js reindex    # rebuild the search index
node apps/server/dist/index.js gen-token  # print a random token
node apps/server/dist/index.js https-setup [address …]  # https for a private / WireGuard address
sudo node apps/server/dist/index.js terminal-setup <user>  # the terminal and workspace in the app
```

## AI agents

AI runs on the server and is configured in the app: **Settings › AI agents**. API keys are stored
on the server and never sent back to your devices.

- **Add as many agents as you like:** Claude (Anthropic API key), Ollama models on your network,
  or anything that speaks the OpenAI API (LM Studio, vLLM, llama.cpp server, OpenRouter, OpenAI).
- **Test connection** checks the address and model, lists the installed models to pick from,
  and explains common problems.
- **Enable or disable** an agent with its switch.
- **Choose who does what.** Each task has its own priority list:

| Task | What it does |
| --- | --- |
| Handwriting to text | *Convert to text*, plus automatic recognition so handwriting is searchable |
| Clean up converted text | Second pass: a general model fixes misread words, rejoins wrapped lines and tidies lists and headings. With no agent here, *Convert to text* uses a *Compile notes* text model that isn't also a handwriting reader |
| Text from images | Reads text in photos, screenshots and charts so search finds them |
| Text from PDFs | Extracts PDF text for search (Claude only) |
| Compile notes | Turns a whole note into a clean document; also sets out imported recipes and pages |
| Ask your notes | Answers questions from your notes (uses *Compile notes* agents when empty) |
| Audio to text | Transcribes recordings and meetings (a Whisper server; see *Audio to text* below) |
| Search by meaning | An embedding model (e.g. `nomic-embed-text`) for search by meaning, related notes and Ask |

  The first enabled agent in a list is tried first. If it fails (unreachable, timed out, wrong
  model, refused), the next one takes over automatically. The last error shows on the agent's
  card.
- **Reading style.** OCR models read letters well but lose page layout. With *line by line*
  (the default for non-Claude agents), Reconnotes finds each written line, bullet and indent
  from your pen strokes, reads the lines one at a time and rebuilds the nested lists itself.
  Unchanged lines are not re-read. *Whole page* suits general vision models like Claude.
- Agents that can't read images still work for *Compile*: the server transcribes the
  handwriting with your handwriting agents first and hands them text.

- **The GPU.** On a small card, Reconnotes unloads one model before loading the next so nothing
  runs half on the CPU. With more than one card (or a bigger one), models that fit stay loaded side
  by side. Run `deploy/gpu-stats.py` on the Ollama machine so it can see each card's memory (the
  *In memory* bar in *Jobs*); see the Speaches guide.

### Photos of pages

*Import › Photos of pages* reads photos of recipes, handwriting, printed pages and directions. In
the iPhone/iPad app the text is read on the device by Apple's text recognition. From a browser,
the server reads the print with [Tesseract](https://github.com/tesseract-ocr/tesseract)
(`sudo apt install tesseract-ocr`; the log says "Tesseract found" on start) – exact words with
where each one is, so columns and grids are read in order – and shows doubtful bits (small
fractions, tiny amounts) close up to your vision model. Without Tesseract, the vision model reads
the photos. A text model then sets the text out as a recipe, steps or a note, and what it writes is
checked against what was read, so nothing is made up. For pages in other languages, install their
packs (e.g. `tesseract-ocr-fra`) and set `RECON_TESSERACT_LANG=eng+fra`.

### Connecting your Ollama machine

Ollama only accepts connections from its own machine unless told otherwise. On the Ollama
machine:

```bash
sudo systemctl edit ollama
# add these two lines, then save:
# [Service]
# Environment="OLLAMA_HOST=0.0.0.0:11434"
sudo systemctl restart ollama
```

Then add an **Ollama** agent with the address `http://<ollama-machine-ip>:11434` and press
**Test connection**. If your OCR model works better with a short instruction, set one under
*Advanced › Handwriting prompt*.

### Audio to text

**Already running Home Assistant's Whisper (`wyoming-faster-whisper`)?** Use it: add an agent of
kind **Wyoming speech-to-text**, address `tcp://<whisper-ip>:10300` (find the port with
`ss -tlnp` on that machine) and press **Test connection**. The Reconnotes server converts
recordings with `ffmpeg` (`sudo apt install ffmpeg`), and Home Assistant keeps working as before.

Every recording and audio file has a transcript (*Show transcript*), which search finds too. Its
**Transcribe** button reads the recording again and replaces that transcript – with the server's
**Audio to text** agents (any OpenAI-compatible speech-to-text server, or Wyoming) when there are
any, otherwise with Apple's speech recognition on the iPhone/iPad. The transcript says which made
it ("Transcribed by …"). Ollama and Claude can't transcribe audio.

**Meetings** are always transcribed by the server's Audio to text agent when there is one (Apple's
recognition is made for dictation, not a room of people – it's only used when the server can't).
The names and terms in *Settings › Handwriting & speech › Your words* are passed to Whisper as a hint, so it spells them
right; *Language spoken* (same page) tells it the language instead of it guessing. A word it still
mishears is fixed once – ⋯ → *Fix a misheard word…* – in one transcript or all of them, and new
transcripts come out fixed. Silences are skipped (no phrases made up in the quiet). A long meeting is
read in parts of about eight minutes, each written up, then put together – so the end of a long
meeting is covered as well as its start; a redo with the same transcript reuses each part's notes
and only puts them together again. With an embedding model (the one search by meaning uses, e.g.
`nomic-embed-text`) the meeting is also read by meaning: the parts are cut where the talk changes
subject, so a topic isn't split between two; a point worded differently from what was said still
counts as said (names and numbers are still checked); and its ▶ link goes to where it was meant. Each point in the notes gets a **▶ time** link to where it was
talked about in the recording (found by the words the point and the transcript share; it needs
the word times Whisper gives). While a recording plays, a slim player stays under the toolbar once
its own player scrolls out of view, and the transcript scrolls in its own box.

**New meeting** opens the meeting's note with an optional setup first: its name, who's there (people
from recent meetings are a tap away) – or just how many people, with no time for names – and the
agenda, then **Start recording** (or **Just record**). The number goes on the note's Attendees line
("Attendees: 6 people") and caps how many voices the speaker labels find; a recording's ⋯ → *How many
people spoke…* sets it afterwards and redoes the notes with the voices told apart again.
The names are Whisper's spelling hint; the notes follow the agenda. With the speaker service
(`deploy/diarize.py`, see the Speaches setup guide, step 13) the transcript is told apart by voice:
each turn is labelled, you name the voices with a tap, and the meeting notes say who said what.
A voice you've named is recognised in later recordings and named by itself; voices heard for only
a few seconds are folded into whoever was speaking around them.

**Settings › Prompts** shows what the AI is told for each kind of job, and lets you change it: the
parts of the meeting-notes prompt that decide what the notes say (what counts as a decision, an open
question, an action item), and your own standing instructions for meeting notes, handwriting,
pictures and PDFs, summaries, to-dos, clean-up and Ask (e.g. "We are FRC team 1234"). Each has
**Reset to default**. Also there: how long each part of a long meeting is, and whether the model
thinks before writing (better) or answers straight away (faster).

**Each top-level folder keeps to itself.** Voices you name, the people offered in a meeting's setup
and the words you fix in transcripts are learned per top-level folder (with its subfolders): people
from your *Work* folder are never looked for, offered or spelled in, say, a *Robotics* folder's
meetings. Notes outside any folder share their own.

A self-hosted Whisper server next to Reconnotes. Without Docker (e.g. in an LXC container), follow
[`docs/setup/Speech to text with Speaches.md`](docs/setup/Speech%20to%20text%20with%20Speaches.md),
which includes fixes for the usual GPU-library problems. With Docker (uses the GPU if Docker has access to it):

```bash
docker run -d --name speaches --restart unless-stopped --gpus all -p 8000:8000 \
  ghcr.io/speaches-ai/speaches:latest-cuda
# download a model once (use the :latest-cpu image instead if there's no NVIDIA GPU)
curl -X POST http://localhost:8000/v1/models/Systran/faster-whisper-small
```

Then add an agent: kind **OpenAI-compatible**, address `http://<server-ip>:8000/v1`, model
`Systran/faster-whisper-small` (or `-medium` / `deepdml/faster-whisper-large-v3-turbo-ct2` for
better accuracy).

Which model: for meetings, use **`deepdml/faster-whisper-large-v3-turbo-ct2`** – far more accurate
than *small* or *medium* on several people talking at a distance, and fast. It needs about 2 GB of
GPU memory (int8). On a small card (8 GB) an 8B language model may not fit beside it: Reconnotes
notices and unloads Whisper first for that model (bigger cards keep both loaded). On an older NVIDIA card
(GTX 10-series) start the container with `-e WHISPER__COMPUTE_TYPE=int8`: those cards are slow at
16-bit maths. Without a GPU, use `Systran/faster-whisper-small` – large models are too slow on a CPU
for a long meeting. Agents whose model name contains "whisper" are put on *Audio to text*
automatically. OpenAI itself works too (`https://api.openai.com/v1`, model `whisper-1`).
With an agent set up, new recordings are also transcribed in the background so search finds
them. The old `RECON_TRANSCRIBE_URL` setting is turned into such an agent on start.

Older setups that used `ANTHROPIC_API_KEY` / `RECON_OLLAMA_*` environment variables are imported
as agents on first start; after that the app is in charge.

## The iPhone and iPad app

The iOS app is the same web app in a native shell
([Capacitor](https://capacitorjs.com)), plus a small Swift bridge that forwards Apple Pencil
double-tap and squeeze to the app. You need a Mac with Xcode 16+ and an Apple ID.

```bash
npm install
npm run ios:sync -w @reconnotes/web    # build the app and copy it into the Xcode project
npm run ios:open -w @reconnotes/web    # opens Xcode
```

In Xcode, select the **App** target › *Signing & Capabilities*, choose your team, plug in your
iPad, and press Run. A free Apple ID works, but the app must be re-installed every 7 days; a paid
developer account removes that limit and allows TestFlight.

**Apple's on-device handwriting recognition.** In the iOS/iPadOS app, *Convert to text* (for
drawings and pictures) and the background recognition that makes handwriting searchable use
Apple's Vision text recognizer, which runs on the iPad itself: fast, private, free and offline.
Reconnotes still works out the structure (lines, bullets, indentation) from your strokes and only
asks Apple to read each line. The text is synced, so it's searchable on every device, and the
server skips its own recognition for those drawings. Your server's AI agents are used when Apple
finds nothing, or in the web app. Settings › *Handwriting recognition on this device* switches it
off or adds a polish pass with your clean-up agent.

**Open in Reconnotes.** Files, Mail and other apps offer *Open in… / Copy to Reconnotes* for
pictures, PDFs, recordings and other files: each becomes a new note. Nothing to set up.

**Share → Reconnotes (share sheet) and the Quick capture widget.** To share links from Safari,
photos from Photos, recordings from Voice Memos and so on, and to get the Home Screen and Lock Screen
widget, add the app extensions once, on the Mac. Sharing offers *New note* or one of your pinned
and recent notes to add to the end of.

```bash
gem install --user-install xcodeproj                      # once (or: sudo gem install xcodeproj)
npm run ios:add-extensions -w @reconnotes/web
```

This adds the *ShareExtension* and *ReconNotesWidget* targets, embeds them in the app, and gives
the app and the share extension the App Group `group.com.reconnotes.app`. Everything is signed with
the App target's team. Then run the app from Xcode as usual. It's safe to run again after updates.

**Notifications from your server (push).** Real iPhone / iPad notifications, sent by your server
straight to Apple's push service – no other service. Needs a paid Apple Developer Program
membership (Apple doesn't allow push for apps signed with a free Apple ID).

1. On developer.apple.com: *Certificates, IDs & Profiles › Keys › ＋*, tick *Apple Push
   Notifications service (APNs)*, and download the `.p8` key. Note its Key ID and your Team ID.
2. On the Mac, switch push on for the app once, then build and run from Xcode:
   ```bash
   npm run ios:enable-push -w @reconnotes/web
   ```
   (Or in Xcode: *App target › Signing & Capabilities › ＋ Capability › Push Notifications*.)
3. In the app: *Settings › Notifications*, enter the Key ID, Team ID and the `.p8` contents (once,
   from any device), then tick *Notify me when a job I started here finishes* on each iPhone / iPad
   and tap *Send a test*.

Each device gets notifications for the jobs it started, and none while it's open on screen (it
shows the result itself). Builds from Xcode and TestFlight builds both work.

`npm run ios:setup -w @reconnotes/web` (share extension, widget, push) switches push on only when
your signing team can have it: a free Apple ID (Personal Team) can't, so it's left off (or taken
off again) – use ntfy or the Home Assistant companion app instead (*Settings › Notifications ›
Server notifications*). `npm run ios:disable-push` takes it off by hand.

**Siri and Shortcuts.** *"New note in Reconnotes"*, *"Record a Reconnotes voice note"* and
*"Scan into Reconnotes"* work with Siri, Spotlight, the Action button and the Shortcuts app with no
setup. The links `reconnotes://new?text=…`, `reconnotes://record` and `reconnotes://scan` also work
from anywhere.
(By hand instead: *File › New › Target › Share Extension* named **ShareExtension**, run
`sh apps/web/ios/App/ShareExtension-src/install.sh`, and add the App Group to both targets.)

Shared things land in a new note the next time you open Reconnotes. App Groups need a paid
Apple developer account; with a free Apple ID, use *Open in Reconnotes* instead.

**No Mac?** Serve the web app from your server, open it in Safari on the iPad, and use
*Share › Add to Home Screen*. It works offline and supports Apple Pencil pressure, but Pencil
double-tap and squeeze need the native app. Serve it over HTTPS (e.g. Tailscale); browsers only
allow offline app caching on secure origins.

## Tests

```bash
npm test                 # core + server: CRDT merges, folders, search, attachments, backups, restore, export/import, device keys, sharing, imports, recipes
npm run build && npm run e2e   # browser test: two devices, offline edits, drawing, undo, search
```

Every push runs these on GitHub Actions, plus an iOS simulator build of the app with its extensions
(`.github/workflows/ci.yml`). Swift mistakes show up there, not only on the Mac.

## License

MIT
