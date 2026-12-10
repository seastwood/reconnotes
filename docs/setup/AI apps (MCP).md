# AI apps (MCP)

Claude Code, Claude Desktop and other AI apps can read your notes while they work. Ask "read my *Website bugs* note and fix the first item", and Claude finds the note, reads it, and looks at its pictures, with no copying and pasting. This uses MCP (the Model Context Protocol), a standard way for AI apps to call tools that another program offers.

Your subscription or tokens in that app pay for the AI. Your Reconnotes server only answers its questions.

## What an app can do

- **list_folders**: the folders shared with it.
- **list_notes**: the notes in a folder, newest first.
- **search_notes**: the same search as the app's. It covers typed text, handwriting, text in pictures and PDFs, and transcripts. With an embedding model it also finds notes by meaning.
- **read_note**: a whole note as Markdown, with to-dos as `- [ ]` and `- [x]`, the text read from its handwriting, pictures and recordings, and its pictures and drawings as images.

It's **read only**: an app can't change, add or delete anything.

## Connect an app

1. In Reconnotes, open **Settings › AI agents › AI apps that read your notes** and click **Connect an AI app**.
2. Name it ("Claude Code on my Mac"), and choose **only these folders** or **all notes**. The folders inside a chosen folder come along. Password-protected folders are never shared, not even with *all notes*.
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
