#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
blood=$(command -v "${CREW_BLOOD:-blood}")
case "$blood" in
  /*) ;;
  *) blood="$PWD/$blood" ;;
esac

scratch=$(mktemp -d "${TMPDIR:-/tmp}/crew-monitor-native.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

package="$root/src/monitor-ui"
cp "$package/package.blood" "$package/package.lock" "$package/monitor.blood" "$scratch/"
cp "$root/test/monitor-ui.blood" "$scratch/monitor_tests.blood"
(
  cd "$scratch"
  "$blood" test --offline --frozen
)
