#!/bin/bash
# Helper for the AGS Dynamic Island "voice" pill.
#   status  -> "active|micMuted|meetingSoundMuted|camOn" (1/0 each)
#   sound   -> toggle mute on the meeting app's audio (the app recording the mic)
#   cam-off -> force the camera off via USB unbind (works even mid-call)
#   cam-on  -> rebind the camera (fallback: modprobe)
# Mic mute stays on @DEFAULT_SOURCE@ (handled inline in the widget).

DRV=/sys/bus/usb/drivers/uvcvideo
STORE=/tmp/island-camera-unbound
# Optional root helper that powers the webcam via the EC (a REAL kill-switch: the
# device leaves the USB bus). If present we use it; else we fall back to a
# uvcvideo driver unbind (portable, but only detaches the driver — cam stays
# powered). See install/msi-webcam + install/sudoers-island-camera.example.
WEBCAM_EC=/usr/local/bin/msi-webcam

rec_pids() {
  pactl list source-outputs 2>/dev/null |
    awk -F'"' '/application.process.id/{print $2}' | sort -u
}

# Prints "<sink-input-id> <mute>" for every playback stream owned by an app
# that is currently recording the mic (i.e. the meeting), so we mute only it.
meeting_sinks() {
  local pids
  pids=$(rec_pids | tr '\n' ' ')
  [ -z "$pids" ] && return
  pactl list sink-inputs 2>/dev/null | awk -v PIDS="$pids" '
    BEGIN { n = split(PIDS, a, " "); for (i = 1; i <= n; i++) want[a[i]] = 1 }
    /^Sink Input #/ { id = $3; sub(/#/, "", id) }
    /^[[:space:]]*Mute:/ { m = $2 }
    /application.process.id = / { p = $0; gsub(/[^0-9]/, "", p); if (p in want) print id, m }'
}

case "$1" in
status)
  pids=$(rec_pids)
  active=0; [ -n "$pids" ] && active=1
  mic=0; pactl get-source-mute @DEFAULT_SOURCE@ 2>/dev/null | grep -qi yes && mic=1
  cam=0; [ -e /dev/video0 ] && cam=1
  sound=0
  info=$(meeting_sinks)
  if [ -n "$info" ]; then
    sound=1
    while read -r id m; do [ "$m" != "yes" ] && sound=0; done <<<"$info"
  fi
  echo "$active|$mic|$sound|$cam"
  ;;
sound)
  info=$(meeting_sinks)
  [ -z "$info" ] && exit 0
  allm=1
  while read -r id m; do [ "$m" != "yes" ] && allm=0; done <<<"$info"
  tgt=1; [ "$allm" = 1 ] && tgt=0
  while read -r id m; do [ -n "$id" ] && pactl set-sink-input-mute "$id" "$tgt"; done <<<"$info"
  ;;
cam-off)
  # Prefer the EC kill-switch (real power-off → the webcam leaves the USB bus).
  if [ -x "$WEBCAM_EC" ]; then exec sudo -n "$WEBCAM_EC" off; fi
  # Fallback (no EC helper): detach the uvcvideo driver. Collect ALL bound
  # interfaces first (unbinding one can drop its siblings), then unbind them.
  mapfile -t devs < <(for d in "$DRV"/*-*:*; do [ -e "$d" ] && basename "$d"; done)
  [ ${#devs[@]} -eq 0 ] && exit 0
  printf '%s\n' "${devs[@]}" >"$STORE"
  for n in "${devs[@]}"; do echo -n "$n" | sudo -n tee "$DRV/unbind" >/dev/null 2>&1; done
  ;;
cam-on)
  if [ -x "$WEBCAM_EC" ]; then exec sudo -n "$WEBCAM_EC" on; fi
  # Fallback: rebind the stored interfaces (or reload the module).
  if [ -s "$STORE" ]; then
    while read -r n; do echo -n "$n" | sudo -n tee "$DRV/bind" >/dev/null 2>&1; done <"$STORE"
    rm -f "$STORE"
  else
    sudo -n modprobe uvcvideo 2>/dev/null
  fi
  ;;
esac
