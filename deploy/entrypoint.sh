#!/bin/sh
set -eu

mkdir -p /data/run /data/logs /data/pi/agent /data/pi/web/plugins /data/config

# First start: seed config, branding and skills (the project's when there is one); never overwrite what is on the volume.
P="${FAMULUS_PROJECT_DIR:-}"
if [ ! -e /data/config/config.yaml ]; then
  if [ -n "$P" ] && [ -e "$P/config/config.yaml" ]; then cp "$P/config/config.yaml" /data/config/config.yaml
  else cp /app/config/config.example.yaml /data/config/config.yaml; fi
fi
if [ ! -e /data/config/branding.yaml ]; then
  if [ -n "$P" ] && [ -e "$P/branding.yaml" ]; then cp "$P/branding.yaml" /data/config/branding.yaml
  else cp /app/dist/webui/branding.yaml /data/config/branding.yaml; fi
fi
mkdir -p /data/skills
if [ -d /app/skills-default ] && [ -z "$(ls -A /data/skills 2>/dev/null)" ]; then
  cp -a /app/skills-default/. /data/skills/
fi

node /app/dist/setup/piweb-profile.js -c /data/config/config.yaml

# Modules: their session variables (sourced so PI Web inherits them) and their tools in /app/tools.
node /app/dist/index.js prepare -c /data/config/config.yaml --env-out /data/run/session.env --tools-dir "${TOOLS_DIR:-/app/tools}"
. /data/run/session.env

# PI Web plugin name and logo from branding.yaml.
node /app/dist/setup/piweb-branding.js

if [ -d /app/piweb-plugins ]; then
  for plugin in /app/piweb-plugins/*/; do
    [ -d "$plugin" ] || continue
    name=$(basename "$plugin")
    target="/data/pi/web/plugins/$name"
    [ -L "$target" ] || rm -rf "$target"
    ln -sfn "${plugin%/}" "$target"
  done
fi

# ask_user off unless a module answers the questions (e.g. the chat sets it in session.env).
: "${PI_WEB_ASK_USER:=false}"
export PI_WEB_ASK_USER

pi-web-sessiond &
SESSIOND_PID=$!
i=0
while [ "$i" -lt 30 ]; do
  if [ -S "${PI_WEB_SESSIOND_SOCKET}" ]; then break; fi
  if ! kill -0 "$SESSIOND_PID" 2>/dev/null; then
    echo "pi-web-sessiond exited during startup" >&2
    exit 1
  fi
  i=$((i + 1))
  sleep 1
done
if [ ! -S "${PI_WEB_SESSIOND_SOCKET}" ]; then
  echo "pi-web-sessiond did not create its socket in time" >&2
  exit 1
fi

pi-web-server &
WEB_PID=$!
cleanup() {
  trap - TERM INT EXIT
  kill -TERM "$WEB_PID" "$SESSIOND_PID" 2>/dev/null || true
  wait "$WEB_PID" 2>/dev/null || true
  wait "$SESSIOND_PID" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

"$@" &
AGENT_PID=$!
while kill -0 "$AGENT_PID" 2>/dev/null; do
  if ! kill -0 "$WEB_PID" 2>/dev/null || ! kill -0 "$SESSIOND_PID" 2>/dev/null; then
    echo "PI Web exited: stopping the container" >&2
    kill -TERM "$AGENT_PID" 2>/dev/null || true
    wait "$AGENT_PID" 2>/dev/null || true
    exit 1
  fi
  sleep 5
done
wait "$AGENT_PID"
