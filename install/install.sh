#!/usr/bin/env bash
# Dynamic Island — installer.
# Wires up the systemd user service, the `island-timer` CLI, and the timer app's
# .desktop launcher. Idempotent — safe to re-run. The remaining manual bits
# (font, locale, agenda, camera) are printed at the end; see the README.
#
#   ./install/install.sh        (or  bash install/install.sh )
set -euo pipefail

# Repo root = parent of this script's directory.
AGS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXPECTED="$HOME/.config/ags"

say()  { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!! \033[0m %s\n' "$*"; }

# The service runs `ags run`, which loads ~/.config/ags — so the repo must be there.
if [ "$AGS_DIR" != "$EXPECTED" ]; then
  warn "Repo is at  $AGS_DIR  but the service loads  $EXPECTED."
  warn "Move/clone it to ~/.config/ags, then re-run this script."
fi

# 1) systemd user service ----------------------------------------------------
say "systemd service → ~/.config/systemd/user/dynamic-island.service"
mkdir -p "$HOME/.config/systemd/user"
install -m644 "$AGS_DIR/install/dynamic-island.service" \
  "$HOME/.config/systemd/user/dynamic-island.service"
systemctl --user daemon-reload
systemctl --user enable --now dynamic-island.service
say "enabled — check with:  systemctl --user status dynamic-island"

# 2) island-timer CLI --------------------------------------------------------
say "CLI → ~/.local/bin/island-timer"
install -Dm755 "$AGS_DIR/install/island-timer" "$HOME/.local/bin/island-timer"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) warn "~/.local/bin is not on PATH — add it to call 'island-timer' directly." ;;
esac

# 3) timer app launcher ------------------------------------------------------
say "launcher → ~/.local/share/applications/island-timer.desktop"
mkdir -p "$HOME/.local/share/applications"
sed "s#__AGS_DIR__#${AGS_DIR}#g" "$AGS_DIR/install/island-timer.desktop" \
  > "$HOME/.local/share/applications/island-timer.desktop"

# Remaining manual steps -----------------------------------------------------
say "Done. Remaining steps (see README for details):"
cat <<EOF
  • Font     sudo pacman -S ttf-jetbrains-mono-nerd
  • Locale   mkdir -p ~/.local/lib/locale
             localedef -i fr_FR -f UTF-8 ~/.local/lib/locale/fr_FR.UTF-8
  • Agenda   cp agenda-url.example agenda-url && chmod 600 agenda-url   # paste your iCal URL
             python -m venv scripts/agenda-venv
             scripts/agenda-venv/bin/pip install icalendar recurring-ical-events
  • Camera   sudo install -m440 install/sudoers-island-camera.example /etc/sudoers.d/island-camera
             sudo visudo -f /etc/sudoers.d/island-camera               # set YOUR_USER
EOF
