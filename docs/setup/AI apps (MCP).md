# AI apps (MCP)

Claude Code, Claude Desktop and other AI apps can read your notes while they work. Ask "read my *Website bugs* note and fix the first item", and Claude finds the note, reads it, and looks at its pictures, with no copying and pasting. This uses MCP (the Model Context Protocol), a standard way for AI apps to call tools that another program offers.

Your subscription or tokens in that app pay for the AI. Your Reconnotes server only answers its questions.

## What an app can do

- **list_folders**: the folders shared with it.
- **list_notes**: the notes in a folder, newest first.
- **search_notes**: the same search as the app's. It covers typed text, handwriting, text in pictures and PDFs, and transcripts. With an embedding model it also finds notes by meaning.
- **read_note**: a whole note as Markdown, with to-dos as `- [ ]` and `- [x]`, the text read from its handwriting, pictures and recordings, and its pictures and drawings as images.

- **get_context**: your notes tagged `#ai-context` (see *Tell AI apps what to know* below).
- **recent_changes**: notes made or edited, and to-dos for AI that changed, since a time such as "6h" or "2d". An app picks up where it left off without listing everything again.

- **list_tasks**: the to-dos handed to AI, with their state.

An app whose key has **May work on tasks** ticked can also take those to-dos:

- **claim_task**: takes a *Ready for AI* to-do. It shows *working* in the note at once, and no other app can take it. A claim lasts 30 minutes, and each update renews it. The app gets the to-do, the headings it sits under, the notes it links to, and your context notes for its folder.
- **update_task**: a progress line under the to-do.
- **complete_task**: ticks the to-do and writes a short summary under it. A longer result goes in its own note, *Result: …*, linked from the to-do. Result notes are kept in an **AI results** folder inside the to-do's folder, so they don't crowd your notes. It's made with the folder's first result, and the result notes written there before move into it then.
- **drop_task**: gives the to-do up and says why.
- **ask_user**: writes a question under the to-do and waits for your answer.

An app whose key has **May add to notes and make new ones** ticked (off unless you tick it) can also write, when you ask it to keep something:

- **create_note**: a new note from Markdown, in a folder it may see, marked *Written by* the app.
- **append_to_note**: adds to the end of a note, or to the end of one of its sections (under a heading). Nothing already there changes.
- **move_note**: moves a note to another folder it may see.
- **make_3d_model** and **change_3d_model**: add a 3D model to a note or change one. The app writes the Sculta script itself, or describes the model and your AI writes it. It gets a picture of the result back. **get_3d_language** describes the script language. See [[3D models]].

Your devices get a notification when a task is done, dropped or has a question. Before an app writes in a note, Reconnotes saves a version, so *Versions* can always take it back. An app can't change or delete your text, delete notes, write in a read-only folder, or touch anything it wasn't given. A key with neither *May work on tasks* nor *May add to notes* is read only.

## Tell AI apps what to know

Put `#ai-context` in a note to make it context for AI apps: who you are, where a project's code lives and which branch to use, how you like answers. An app gets these notes as soon as it connects, again with each to-do it takes, and with **get_context**.

- A context note **in a folder** applies to that folder and every folder inside it. For example, a note in *Reconnotes Claude Ready Prompts* saying "The code is github.com/you/reconnotes, branch main" means Claude starts every to-do there in the right place.
- A context note **in no folder** applies everywhere, but only apps that may read every note get it.
- An app only gets the context notes it's allowed to read.

## Your own AI helps

If your server has an AI of its own (*Settings › AI agents*, for example Ollama on your hardware), connected apps can also use it. This costs the app none of its tokens:

- **ask_home_ai**: Claude asks your AI a question about your notes, such as "what did we decide about the footer?". Your AI searches and reads the notes itself and answers with the notes it used, so Claude reads a paragraph instead of ten notes. It only sees the folders the app's key may see.
- **home_ai_work**: Claude hands your AI a routine text job, like summarising, pulling out names or dates, translating or a first draft. It gives the text, or names a note, which your server reads itself.
- **hand_to_home_ai**: Claude passes a simple to-do on to your AI, which does it in the background and reports in the note. This needs *May work on tasks* too.

These jobs show in **Jobs** and take their turn there, so they never run beside your other AI work. Your AI is slower and less capable than Claude, so Claude is told to check what matters.

**You decide what each app may do with your AI.** When you make or edit a key (the pencil), tick any of: *Ask your AI about the notes it can see*, *Give your AI text jobs*, and *Pass simple to-dos on to your AI*. An app only sees the tools you ticked, and keys made before this have none ticked. Under **What AI apps may do with your AI** you choose for every app:

- **Only AI on your own network** (on by default): apps' work runs only on agents whose address is on your network, such as Ollama at home. It never runs on a cloud or paid service like the Claude API, even if that agent is in your list. The list shows which of your agents count as yours. Your own *Ask your notes* and the to-dos you give your AI yourself aren't affected.
- **Requests an hour, for each app** (30 by default; 0 switches it off): asks, text jobs and to-dos passed on all count. Each app may also have only 3 requests waiting at once.

## Hand a to-do to AI

- Click the robot beside a to-do to mark it **Ready for AI**, or use *⋯ › Hand open to-dos to AI* for every open to-do in the note.
- Then tell Claude: "take the Ready for AI tasks in *Website bugs*". It claims them one by one, works, and reports back in the note.
- **Or give it to your own AI**: click the tag › *Give it to your AI*, or use *⋯ › Hand open to-dos to your AI*. Your server picks it up at once and works on it through *Jobs*. It ticks the to-do with a summary and a result note, asks you a question, or drops it if it can't be done in text. AI apps leave these to-dos alone. If your AI's server is asleep, the to-do waits and it tries again by itself.
- Click a to-do's coloured tag to hand it back or take it back from AI. When AI asks a question, the tag says *asks – answer*: click it, type your answer and **Send**. The answer goes under the question, and the to-do is ready for AI again, so the AI (or an automation) picks it up with your answer.
- A folder's ⋯ menu lists the AI apps that can read it, and a robot on the folder means it's shared with one.

## Connect an app

1. In Reconnotes, open **Settings › AI agents › AI apps that read your notes** and click **Connect an AI app**.
2. Name it ("Claude Code on my Mac"), and choose **only these folders** or **all notes**, and whether it **may work on tasks**. The folders inside a chosen folder come along. Password-protected folders are never shared, not even with *all notes*.
3. Click **Make a key**. The key is shown once, with what to copy for each app:
    - **Claude Code**: run the `claude mcp add …` command once in Terminal. Check it with `claude mcp list`, which should say *reconnotes … Connected*. No Claude Code yet ("command not found: claude")? Install it with `curl -fsSL https://claude.ai/install.sh | bash`. If the installer says `~/.local/bin` isn't in your PATH, run `echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc`. Then run `claude` once to sign in.
    - **Claude Desktop**: save the small connector with the `curl` command (it needs Node.js on the Mac). Then add the lines shown to Claude Desktop's config (*Settings › Developer › Edit Config*) and restart Claude.
    - **Other MCP apps**: the address `https://<server address>/mcp` (Streamable HTTP), with the header `Authorization: Bearer <key>`.

Each app gets its own key. The list shows when each was last used and what it did. Click the pencil to change its folders, which takes effect at once. **Switch off** stops it straight away.

## Good to know

- **The app reaches your server the way your devices do**, on your home network or over your VPN. claude.ai on the web and the Claude phone app connect from Anthropic's servers, not from your device, so they can't reach a private server.
- **A private certificate** (see [[HTTPS with a private certificate]]): Node-based apps have to trust it too. Download it from `https://<server address>/ca.crt` and set `NODE_EXTRA_CA_CERTS=/path/to/Reconnotes-CA.crt` when starting the app. For Claude Desktop, add `"env": { "NODE_EXTRA_CA_CERTS": "/path/to/Reconnotes-CA.crt" }` next to `"command"` in the config.
- An app's key opens **only** `/mcp`. It can't sync, see settings or use the app's API, and your device keys don't work at `/mcp`.

## If it doesn't connect

| What you see | What to do |
|---|---|
| `claude mcp list` says *Failed to connect* | Check the address in a browser on the same Mac: `https://<server address>/api/health` should answer. If it doesn't, connect the VPN. |
| *unauthorized* / 401 | The key was switched off or mistyped. Make a new one. |
| A certificate error | Your server uses a private certificate; see *A private certificate* above. |
| Claude doesn't find a note | Check which folders the key may see (the pencil in the list). |
