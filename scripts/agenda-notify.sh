#!/usr/bin/env bash
# Show a calendar event's details as a CLICKABLE desktop notification (mako).
# Called by the island when an agenda item is clicked.
# Args:  DATE  TITLE  TIME  END  LOC_B64  VIDEO  DESC_B64
# Clicking the notification (mako: on-button-left=invoke-action default for
# app-name "Agenda") opens the video link, or Google Calendar on that day.
export LC_ALL=C.UTF-8 LANG=C.UTF-8
date="$1"
title="${2:-Événement}"
time="$3"
end="$4"
loc="$(printf '%s' "$5" | base64 -d 2>/dev/null)"
video="$6"
desc="$(printf '%s' "$7" | base64 -d 2>/dev/null)"

# What a click opens: the video link, else Google Calendar on the event's day.
open_url="$video"
[ -z "$open_url" ] && [ -n "$date" ] && open_url="https://calendar.google.com/calendar/r/day/${date//-//}"

body=""
when="$time"
[ -n "$time" ] && [ -n "$end" ] && when="$time – $end"
[ -n "$when" ] && body+="🕐 $when"$'\n'
[ -n "$loc" ] && body+="📍 $loc"$'\n'
[ -n "$video" ] && body+="🔗 Rejoindre la visio (clic)"$'\n'
[ -n "$desc" ] && body+=$'\n'"$desc"

# notify-send -A implies --wait (blocks until the notification is acted/closed).
# Run it DETACHED (fds to /dev/null) so the island's call returns immediately;
# on the "default" action (a click) open the URL. The handler is a child of the
# long-lived island process, so it survives until the notification is dismissed.
{
  action="$(notify-send -a Agenda -i x-office-calendar -t 30000 -A "default=Ouvrir" "$title" "$body")"
  [ "$action" = "default" ] && [ -n "$open_url" ] && xdg-open "$open_url"
} </dev/null >/dev/null 2>&1 &
disown 2>/dev/null
exit 0
