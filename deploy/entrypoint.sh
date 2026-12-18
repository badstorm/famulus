#!/bin/sh
set -eu

mkdir -p /data/run /data/logs /data/config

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

# The modules' tools in /app/tools; their session variables are set by the agent itself.
node /app/dist/index.js prepare -c /data/config/config.yaml --tools-dir "${TOOLS_DIR:-/app/tools}" > /dev/null

exec "$@"
