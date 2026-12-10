# Install the server

Reconnotes runs on any Linux machine with Node.js 20 or newer, or with Docker. Every device syncs through it, and the AI runs on it.

## Option A: systemd (recommended)

1. Get the code and build it:

```bash
sudo git clone https://github.com/seastwood/reconnotes /opt/reconnotes
cd /opt/reconnotes && sudo npm ci && sudo npm run build
```

2. Create the service user and the settings file:

```bash
sudo useradd --system --home /var/lib/reconnotes --create-home reconnotes
sudo cp apps/server/.env.example /etc/reconnotes.env
sudo nano /etc/reconnotes.env
```

Set `RECON_TOKEN` to a long random secret (make one with `node apps/server/dist/index.js gen-token`). Every device needs it once, to connect.

3. Start it, now and at every boot:

```bash
sudo cp deploy/reconnotes.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now reconnotes
```

4. Check it's running: `journalctl -u reconnotes -n 20` shows "listening on http://0.0.0.0:8787". Open `http://<server address>:8787` in a browser: that's the app.

## Option B: Docker

```bash
cp apps/server/.env.example .env      # set RECON_TOKEN
docker compose up -d
```

Docker is the quickest way to try Reconnotes. But a server in a container can't log in to its own machine, so **the terminal and the [[Workspace]] need option A**. Everything else works the same.

## Updating

```bash
sudo reconnotes-update
```

It gets the newest code of `main`, shows what's new, builds it, restarts the service and checks that it came back (with the log if it didn't). A server still on an old branch is moved to `main`. *Settings › Sync › Server version* shows which version the server runs and whether it's behind.

The first time, the command doesn't exist yet. Run the script once and it sets the command up:

```bash
cd /opt/reconnotes && sudo git pull && sudo bash scripts/update.sh
```

The version check asks GitHub only when you open that setting (or an AI app connects), at most once an hour. `RECON_UPDATE_CHECK=false` switches it off.

Your notes live in `/var/lib/reconnotes` (Docker: the `reconnotes-data` volume) and are untouched by updates.

If you'll transcribe recordings with a Home Assistant Whisper server, also install ffmpeg: `sudo apt install ffmpeg`.

To import photos of printed pages (recipe cards, book pages) from a browser – Safari on a phone or a laptop – also install Tesseract: `sudo apt install tesseract-ocr`. It reads the print on your server, exactly and with where each word is, as the iPhone and iPad app does on the device; without it, your AI's vision model reads the photos, which is less exact with small print and fractions. The server finds it by itself (the log says "Tesseract found" when it starts). For pages in other languages, add their packs (e.g. `tesseract-ocr-fra`) and set `RECON_TESSERACT_LANG=eng+fra`.

To import older Office files (.doc, .xls, .ppt) and Apple's Pages, Numbers and Keynote files as notes you can edit, also install LibreOffice without its desktop parts: `sudo apt install libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui`. The server finds it by itself (or set `RECON_SOFFICE` to the path of `soffice`). Word, Excel, PowerPoint, OpenDocument, PDF, RTF, HTML, CSV and text files are read without it.

Next: [[Connect your devices]].
