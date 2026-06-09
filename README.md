# Arch Dynamic Island

An iPhone‑style **Dynamic Island** for **Hyprland**, built with [AGS v3](https://aylur.github.io/astal/) (Aylur's GTK Shell / Astal + gnim). A floating, opaque, top‑centre overlay that replaces the usual waybar centre with a live, animated pill.

> Built and tested on [omarchy](https://omarchy.org) (Arch + Hyprland). It works on any Arch + Hyprland setup; a few features lean on omarchy helpers (weather, screen‑recording, theme colours) and degrade gracefully without them — see **Notes**.

<!-- TODO: add a screenshot, e.g.  ![Dynamic Island](docs/screenshot.png) -->

---

## Features

- **Date / time pill** with a weather glyph, centred at the top.
- **Calendar dropdown** on hover — a custom month grid (FR), `‹ ›` navigation, today highlighted, plus the day's **Google Calendar agenda** in a second column (via your *secret iCal URL*, no OAuth).
- **Music pill** (left/right slot): round album art at rest, expands on hover to a scrolling title + ⏮ ⏯ ⏭ controls. Album art fetched per track.
- **Voice pill** (while an app records the mic): a pulsing red dot; on hover, mute toggles for **camera / speaker / mic**. The camera toggle is a real USB kill‑switch (works mid‑call).
- **Next‑meeting reminder**: a side pill "⏱ 12′ Title" when a calendar event is within 15 min; click to join the video call. Hover to reveal a ✕ to dismiss it.
- **Countdown timer** + a standalone control app, **screen‑recording chrono**, and a **low‑battery warning** (a pill that pops over the clock when the battery gets low).
- **Gooey / metaball animations**: side pills "bud off" the centre pill with a liquid neck (native GSK render nodes, no GLSL).
- **Theme‑agnostic**: colours are read from the active omarchy theme; fully opaque, iPhone‑island look.

The three pills are independent Hyprland layer‑shell windows on the `overlay` layer, so expanding one never moves another.

---

## Requirements

Arch packages (names may vary):

```sh
# core
sudo pacman -S aylurs-gtk-shell gtk4-layer-shell    # AGS v3 (the `ags` CLI) + layer shell
sudo pacman -S playerctl                            # now‑playing (music pill)
# pipewire/pulse (pactl) is usually already present  — voice pill
sudo pacman -S ttf-jetbrains-mono-nerd              # the pill font + glyphs
```

- **Hyprland** (Wayland compositor).
- `curl` (album‑art download).
- For the **agenda**: `python` (a local venv is created — see below).
- Tested with `ags` **3.1.0**.

---

## Install

This repo **is** your `~/.config/ags`.

```sh
# back up an existing config first if you have one
mv ~/.config/ags ~/.config/ags.bak 2>/dev/null

git clone git@github.com:C0casio45/Arch-Dynamic-island.git ~/.config/ags
cd ~/.config/ags

# (optional, for editor type‑checking only — not needed to run)
npm install
```

**Quick path:** from the repo root, run **`./install/install.sh`** — it installs the systemd service, the `island-timer` CLI and the timer launcher, then prints the remaining manual steps (font, locale, agenda, camera). Prefer to do it by hand? Follow the sections below instead.

Run it as a **systemd user service** (auto‑restart, logs to the journal):

```sh
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/dynamic-island.service <<'EOF'
[Unit]
Description=AGS Dynamic Island
PartOf=graphical-session.target
After=graphical-session.target

[Service]
Type=simple
# French locale for the Gtk.Calendar (generate it without sudo, see below)
Environment=LC_ALL=fr_FR.UTF-8
Environment=LOCPATH=%h/.local/lib/locale
ExecStart=/usr/bin/ags run
Restart=always
RestartSec=2

[Install]
WantedBy=graphical-session.target
EOF

systemctl --user enable --now dynamic-island.service
```

Check it / read crashes:

```sh
systemctl --user status dynamic-island
journalctl --user -u dynamic-island -e
```

> The centre of your **waybar** should be left empty on purpose — the island owns it.

### French locale (for the calendar grid)

The day/month names in the pill are hard‑coded French; the `Gtk.Calendar` needs a `fr_FR.UTF-8` locale. Generate one **without sudo**:

```sh
mkdir -p ~/.local/lib/locale
localedef -i fr_FR -f UTF-8 ~/.local/lib/locale/fr_FR.UTF-8
```

(To switch language: translate the `JOURS` / `MOIS` arrays in `widget/Island.tsx` and drop this locale env.)

---

## Optional features

### Google Calendar agenda

Uses your calendar's **secret iCal URL** (no OAuth, no `gcalcli`).

```sh
cd ~/.config/ags
cp agenda-url.example agenda-url     # then paste your URL into it
chmod 600 agenda-url                 # it grants read access to your calendar — keep it private!

# parser venv (icalendar + recurring events)
python -m venv scripts/agenda-venv
scripts/agenda-venv/bin/pip install icalendar recurring-ical-events
```

Get the URL from **Google Calendar → Settings → (your calendar) → Integrate calendar → "Secret address in iCal format"**. `agenda-url` is git‑ignored — never commit it.

### Standalone timer + control app

```sh
# CLI: island-timer 25  |  island-timer 0.5  |  island-timer stop   (click the pill to pause/resume)
install -Dm755 /dev/stdin ~/.local/bin/island-timer <<'EOF'
#!/usr/bin/env bash
exec ags request -i ags "timer ${*:-}"
EOF
```

A GTK control panel lives at `apps/island-timer-app.js` (`gjs -m apps/island-timer-app.js`); add a `.desktop` launcher if you want it in your app menu.

### Camera kill‑switch (voice pill)

By default the camera toggle **unbinds/binds the `uvcvideo` USB interface** (works even mid‑call; portable across webcams — it only detaches the driver, the device stays powered). It needs a NOPASSWD sudoers rule:

```sh
# /etc/sudoers.d/island-camera  (adjust to your webcam driver)
your_user ALL=(root) NOPASSWD: /usr/bin/modprobe uvcvideo, \
  /usr/bin/tee /sys/bus/usb/drivers/uvcvideo/unbind, \
  /usr/bin/tee /sys/bus/usb/drivers/uvcvideo/bind
```

#### Optional: real power‑off on MSI (`install/msi-webcam`)

> ⚠️ **MSI‑only and hardware‑specific — don't run it blindly.** This flips a raw **EC register (`0x2e` bit 1)** to truly cut the webcam's power (it leaves the USB bus entirely = real privacy). It is **verified only on an MSI GL75 9SE (MS‑17E5, EC `17E5EMS1.101`)**. That register is the one [`msi-ec`](https://github.com/BeardOverflow/msi-ec) uses across the MSI range, so it's *likely* right on other MSI laptops but **not guaranteed**; on **non‑MSI hardware the same EC register may control fans/power rails** — so the script **refuses to run unless the DMI vendor is MSI** (override `MSI_WEBCAM_FORCE=1` only after confirming your own EC layout). Only worth it if `msi-ec` rejects your EC firmware.

```sh
sudo install -m755 install/msi-webcam /usr/local/bin/msi-webcam   # read its warning header first
# then add the msi-webcam lines from install/sudoers-island-camera.example to your sudoers
```

`scripts/voice.sh` uses `/usr/local/bin/msi-webcam` automatically when it's present, otherwise the `uvcvideo` unbind above.

---

## Configuration

- **Colours** are pulled from `~/.config/omarchy/current/theme/waybar.css` (`@background` / `@foreground`). On non‑omarchy setups, edit `themeColors()` in `app.ts` to point at your own colours.
- **`slowmo`** (git‑ignored): write a number (e.g. `8`) to `~/.config/ags/slowmo` and restart the service to play every animation in slow motion — handy for tuning. Absent / `1` = normal speed.
- Most timings, thresholds (battery 20/10/5 %, meeting lead 15 min) and sizes are constants near the top of `widget/Island.tsx` and `widget/Goo.tsx`.

---

## Development

```sh
# type/syntax‑check without showing windows (esbuild bundle)
ags bundle app.ts /tmp/x.js -g 4

systemctl --user restart dynamic-island   # reload after edits
```

Layout: `app.ts` (entry + global CSS + IPC), `widget/Island.tsx` (the windows & logic), `widget/Goo.tsx` (the metaball animation), `widget/Calendar.tsx`, `widget/anim.ts` (the `slowmo` knob), `scripts/` (agenda, voice), `apps/` (the timer app), `install/` (service, launcher, installer).

---

## Notes / caveats

- **omarchy helpers**: weather uses `omarchy-weather-status` / `omarchy-weather-icon`; the screen‑recording chrono watches `omarchy-capture-screenrecording`'s state file. Without them, weather shows "indisponible" and the rec chrono just never appears — everything else works.
- The UI text is **French**; translate `widget/Island.tsx` for another language.
- Layer surfaces can't shrink after growing — transient widgets (calendar, low‑battery warning) are therefore their own windows that map/unmap, not in‑place resizes.

---

## License

No license yet — **add a `LICENSE`** before relying on it (MIT is a good default for a config/dotfiles project).

## Credits

Built on [Aylur's GTK Shell (AGS v3 / Astal)](https://github.com/Aylur/astal). Inspired by Apple's Dynamic Island.
