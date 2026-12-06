#!/bin/bash
# Runs once from cloud-init on a window node's first boot. The window snapshot carries no ingest token, so the
# controller sends the Axiom headers in the Droplet's user data and this script turns them into what a standing
# node gets from deploy: Podman secrets, the unit's Secret lines and the OTLP endpoint. It then runs the boot
# unit again, which renders the templates and restarts the node with export on. Podman wants a pipe on stdin for
# "secret create -" and a working directory the node user can enter, as deploy gives it.
#
# Every edit is checked. A template that does not take one (a snapshot built from other templates) stops the
# script before the restart, with a line on stderr that cloud-init keeps in its output log and the Droplet
# console shows. The node then serves without export, and the API logs logs_export=off when it enters placement.
# No line names a header value. CHALK_WINDOW_ROOT is empty on a node; a test points it at a copy of the files.
set -euo pipefail
root="${CHALK_WINDOW_ROOT:-}"
dir="$root/run/chalk-window-telemetry"
unit="$root/etc/chalk-sfu/chalk-sfu.container.template"
settings="$root/etc/chalk-sfu/sfu.env.template"
trap 'rm -rf "$dir"' EXIT
fail() {
  echo "chalk-window-telemetry: $*; the node runs without export" >&2
  exit 1
}
[[ -s "$dir/endpoint" ]] || fail "the user data has no endpoint"
endpoint="$(cat "$dir/endpoint")"
cd "$root/home/chalk-sfu"
uid=$(id -u chalk-sfu)
systemctl start "user@${uid}.service"
as_sfu() {
  runuser -u chalk-sfu -- env -i HOME=/home/chalk-sfu PATH=/usr/bin:/bin \
    XDG_RUNTIME_DIR="/run/user/${uid}" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/${uid}/bus" "$@"
}
installed=()
for pair in metrics:chalk-sfu-otlp-headers:OTEL_EXPORTER_OTLP_METRICS_HEADERS:Metrics log:chalk-sfu-otlp-log-headers:OTEL_EXPORTER_OTLP_LOGS_HEADERS:Log; do
  IFS=: read -r file secret variable label <<<"$pair"
  [[ -s "$dir/$file-headers" ]] || continue
  as_sfu podman secret rm "$secret" >/dev/null 2>&1 || true
  cat "$dir/$file-headers" | as_sfu podman secret create "$secret" - >/dev/null || fail "podman did not create the $file secret"
  sed -i "s|^# $label export is off:.*\$|Secret=$secret,type=env,target=$variable|" "$unit"
  grep -qx "Secret=$secret,type=env,target=$variable" "$unit" || fail "the unit template has no '# $label export is off' line to replace"
  installed+=("$file")
done
((${#installed[@]})) || fail "the user data has no headers"
sed -i "s|^SFU_OTLP_ENDPOINT=.*\$|SFU_OTLP_ENDPOINT=${endpoint}|" "$settings"
grep -qxF "SFU_OTLP_ENDPOINT=${endpoint}" "$settings" || fail "the settings template has no SFU_OTLP_ENDPOINT line"
systemctl restart chalk-sfu-window.service || fail "the boot unit did not start the node again"
echo "chalk-window-telemetry: export installed for ${installed[*]}"
