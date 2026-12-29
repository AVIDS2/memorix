#!/bin/sh
# Run from the board's private ~/memorix deployment. No global interpreter changes.
set -eu
umask 077
cd "$HOME/memorix"
export TMPDIR="$PWD/tmp"
unset PYTHONPATH PYTHONHOME
py="$PWD/.venv/bin/python"
client="$PWD/current/clients/edge_capture"
case "${1:-}" in
  endurance)
    shift
    exec "$py" -EsB "$PWD/current/scripts/edge-capture/endurance.py" "$@" ;;
  soak)
    shift
    exec flock -n -E 75 /tmp/memorix-station.lock "$py" -EsB "$PWD/current/scripts/edge-capture/live_soak.py" "$@" ;;
  status|offer|ack)
    exec flock -n -E 75 "$PWD/tmp/outbox.lock" "$py" -EsB "$client/board.py" "$@" ;;
  capture)
    # Hold the shared lease for the full read, including retries. Never unlink it.
    exec flock -n -E 75 /tmp/memorix-station.lock "$py" -EsB "$client/capture.py" "$@" ;;
  import|inspect)
    exec "$py" -EsB "$client/capture.py" "$@" ;;
  *)
    echo "Expected status, capture, soak, endurance, import, inspect, offer or ack" >&2
    exit 2 ;;
esac
