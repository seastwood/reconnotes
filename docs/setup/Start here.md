# Start here

These notes came with your Reconnotes server. They cover setting it up and connecting your devices. Edit or delete them freely: the server won't put them back.

1. [[Install the server]]: run Reconnotes on a Linux machine (systemd or Docker).
2. [[Connect your devices]]: the iPhone / iPad app and web app, a key per device.
3. HTTPS: browsers and iOS want it for the microphone, offline use and the clipboard. Pick one:
    - [[HTTPS with a private certificate]]: nothing extra needed; install a profile on each device once. Good for WireGuard or a home network.
    - [[HTTPS with your own domain]]: a domain at Cloudflare plus pfSense and HAProxy; nothing to install on devices. Still private.
4. [[AI agents]]: handwriting to text, summaries, search by meaning and transcription, with Ollama on your own GPU or Claude.
    - [[Speech to text with Speaches]]: Whisper on your own GPU, for accurate transcripts of recordings and meetings.
    - [[AI apps (MCP)]]: let Claude Code or Claude Desktop read the notes in folders you choose.
5. [[Backups and offsite copies]]: what's backed up, restoring, and a second copy somewhere else.
6. [[Sharing folders]]: a read-only link to a folder for someone else, on a port of its own that serves nothing but what you share.
7. [[Terminal in the app]]: a shell on your server from any of your devices, with its own password, over HTTPS only. Off until you switch it on.
8. [[Workspace]]: your projects' code, terminals that keep running, git and notes on one screen, with Claude connected to your notes.
9. [[3D models]]: describe something and your AI designs it as a 3D model in the note, to turn round, change, 3D print or open in CAD.

In each guide, `<server address>` means the address your devices reach the server at, like `192.168.1.20` or `10.8.0.1`.
