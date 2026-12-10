#!/usr/bin/env bash
# Update a Reconnotes server installed from git (Install the server.md, option A):
# get the newest code of `main`, build it, restart the service and check it came back.
#
#   sudo reconnotes-update          # once this script has run once
#   sudo bash /opt/reconnotes/scripts/update.sh
#
# Your notes (RECON_DATA_DIR, /var/lib/reconnotes) are never touched.
# The whole script is read before it runs, so pulling a new copy of it is safe.

main() {
  set -euo pipefail
  local dir branch before after port i
  dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)"
  cd "$dir"
  say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

  if [ "$(id -u)" -ne 0 ] && [ ! -w "$dir/.git" ]; then
    echo "Run it with sudo: sudo $0" >&2
    exit 1
  fi
  if [ ! -d .git ]; then
    echo "$dir isn't a git checkout. With Docker, update with: docker compose pull && docker compose up -d --build" >&2
    exit 1
  fi
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "There are local changes to the code in $dir:" >&2
    git status --short --untracked-files=no >&2
    echo "Keep them with 'git stash' (or drop them with 'git checkout -- .') and run this again." >&2
    exit 1
  fi

  before="$(git rev-parse HEAD)"
  branch="$(git rev-parse --abbrev-ref HEAD)"
  say "Getting the newest code…"
  git fetch --prune origin
  if [ "$branch" != "main" ]; then
    echo "This server was on '$branch': moving it to 'main', where all the work now goes."
    git checkout -B main origin/main
  else
    git merge --ff-only origin/main
  fi
  after="$(git rev-parse HEAD)"
  # what's built may be older than the code (a `git pull` by hand): then build anyway
  local built stale=""
  built="$(sed -n 's/.*"commit":"\([0-9a-f]*\)".*/\1/p' apps/server/dist/build.json 2>/dev/null || true)"
  if [ "$built" != "$after" ] && [ "$before" = "$after" ]; then
    echo "The code is current but the server was built from ${built:-an older version}: building it."
    stale=1
    [ -n "$built" ] && before="$built"
  fi

  if [ "$before" = "$after" ] && [ -z "$stale" ] && [ "${1:-}" != "--rebuild" ]; then
    say "Already up to date: $(git log -1 --format='%h %s (%cd)' --date=short)"
    echo "(Run with --rebuild to build and restart anyway.)"
  else
    if [ "$before" != "$after" ] && git cat-file -e "$before^{commit}" 2>/dev/null; then
      say "What's new:"
      git log --oneline --no-decorate --max-count=30 "$before..$after"
    fi
    say "Installing and building…"
    npm ci --no-audit --no-fund
    npm run build

    if command -v systemctl >/dev/null && systemctl cat reconnotes >/dev/null 2>&1; then
      say "Restarting…"
      systemctl restart reconnotes
      port="$(sed -n 's/^RECON_PORT=//p' /etc/reconnotes.env 2>/dev/null | tail -1)"
      port="${port:-8787}"
      for i in $(seq 1 30); do
        if curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then break; fi
        sleep 1
      done
      if curl -fsS "http://127.0.0.1:$port/api/health" >/dev/null 2>&1; then
        echo "Running again on port $port."
      else
        echo "It didn't answer on port $port after 30 seconds. Its log:" >&2
        journalctl -u reconnotes -n 30 --no-pager >&2 || true
        exit 1
      fi
    else
      say "Built. Restart the server yourself – there's no 'reconnotes' systemd service here."
    fi
  fi

  # the short commands for next time: this update, and the server's own (terminal-setup, https-setup, backup…)
  if [ "$(id -u)" -eq 0 ] && [ -d /usr/local/bin ]; then
    ln -sf "$dir/scripts/update.sh" /usr/local/bin/reconnotes-update
    printf '#!/bin/sh\nexec node %s/apps/server/dist/index.js "$@"\n' "$dir" > /usr/local/bin/reconnotes-server
    chmod 755 /usr/local/bin/reconnotes-server
  fi
  say "Reconnotes runs $(git log -1 --format='%h – %s (%cd)' --date=short)"
  echo "Next time: sudo reconnotes-update. Reload the app on your devices to get the new version."
}

main "$@"
