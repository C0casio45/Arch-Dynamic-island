#!/usr/bin/env bash
# Dynamic Island — Google Calendar agenda feed.
# Prints events in a window around today (default ~180 days back … ~400 ahead;
# override via AGENDA_PAST_DAYS / AGENDA_FUTURE_DAYS env), one per line, as:
#     DATE<TAB>TIME<TAB>TITLE      (DATE = YYYY-MM-DD, TIME = HH:MM or empty for all-day)
# Prints __NOAGENDA__ (→ island shows "Agenda non connecté") when no calendar URL
# is configured or the feed can't be fetched.
#
# Backend: the calendar's SECRET iCal URL (no OAuth, no gcalcli). Setup:
#   Google Calendar (web) → Settings → your calendar → "Integrate calendar"
#   → copy "Secret address in iCal format" → paste it into  ~/.config/ags/agenda-url
# Parsing (incl. recurring events) is done by agenda-ical.py in a local venv.

DIR="$HOME/.config/ags/scripts"
PY="$DIR/agenda-venv/bin/python"

# venv / parser missing → not set up yet.
[ -x "$PY" ] && [ -f "$DIR/agenda-ical.py" ] || { echo "__NOAGENDA__"; exit 0; }

# stderr (fetch/parse diagnostics) is dropped for the island; run by hand to see it.
"$PY" "$DIR/agenda-ical.py" 2>/dev/null
exit 0
