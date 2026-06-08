#!/usr/bin/env bash
# Dynamic Island — meeting reminders. Run periodically by a systemd user timer
# (island-agenda-reminders.timer, every 5 min). Fires a desktop notification
# ~LEAD minutes before each of TODAY's timed events. De-duplicates via a state
# file so each event is reminded at most once per session.
export LC_ALL=C.UTF-8 LANG=C.UTF-8

LEAD="${LEAD:-10}" # minutes of heads-up (change here, or override via env for testing)
DIR="$HOME/.config/ags/scripts"
STATE="${XDG_RUNTIME_DIR:-/tmp}/island-reminded" # wiped on logout/reboot — fine

today="$(date +%F)"
now_min=$((10#$(date +%H) * 60 + 10#$(date +%M)))

# Today's timed events only (skip all-day = empty time). Narrow expansion window
# (this runs every 5 min and only needs today) — no point expanding ~580 days.
AGENDA_PAST_DAYS=0 AGENDA_FUTURE_DAYS=2 bash "$DIR/agenda.sh" 2>/dev/null |
  awk -F'\t' -v d="$today" '$1==d && $2!=""' |
  while IFS=$'\t' read -r date time title end locb video descb; do
    ev_min=$((10#${time%%:*} * 60 + 10#${time##*:}))
    delta=$((ev_min - now_min))
    # within the heads-up window and still upcoming?
    [ "$delta" -ge 0 ] && [ "$delta" -le "$LEAD" ] || continue

    key="$date $time $title"
    grep -qxF "$key" "$STATE" 2>/dev/null && continue # already reminded
    echo "$key" >>"$STATE"

    when="$time"
    [ -n "$end" ] && when="$time – $end"
    body="🕐 $when"
    loc="$(printf '%s' "$locb" | base64 -d 2>/dev/null)"
    [ -n "$loc" ] && body+=$'\n'"📍 $loc"
    [ -n "$video" ] && body+=$'\n'"🔗 Rejoindre la visio (clic)"

    head="$title"
    [ "$delta" -le 0 ] && head="Maintenant — $title" || head="Dans $delta min — $title"

    # Clickable: a click opens the video (else Google Calendar that day). The
    # handler is detached (so the timer's oneshot can exit) — the .service uses
    # KillMode=process so systemd doesn't reap it when ExecStart returns.
    open_url="$video"
    [ -z "$open_url" ] && open_url="https://calendar.google.com/calendar/r/day/${date//-//}"
    {
      action="$(notify-send -a Agenda -i appointment-soon -u normal -t 0 -A "default=Ouvrir" "$head" "$body")"
      [ "$action" = "default" ] && [ -n "$open_url" ] && xdg-open "$open_url"
    } </dev/null >/dev/null 2>&1 &
    disown 2>/dev/null
  done
exit 0
