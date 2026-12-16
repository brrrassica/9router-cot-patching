#!/usr/bin/env bash
# Install / inspect / remove the CoT patch for 9Router.
#
#   ./install.sh install     copy apply.mjs into the data volume, print the
#                            entrypoint line you must add to compose
#   ./install.sh status      is the patch live in the running container?
#   ./install.sh restore     undo (removes script; recreate the container to revert the chunk)
#
# ROUTER_DIR defaults to the current directory ($PWD); set it if your
# compose project lives elsewhere.

set -euo pipefail

ROUTER_DIR="${ROUTER_DIR:-$PWD}"
PATCH_DIR="$ROUTER_DIR/data/patch"
CONTAINER="${CONTAINER:-9router}"
ORIG_MD5="2ffb857eab3fbf598ce1194a1c72e803"   # stock v0.6.3 chunk 8895.js

die() { echo "error: $*" >&2; exit 1; }

need_compose() {
  [ -f "$ROUTER_DIR/docker-compose.yml" ] || [ -f "$ROUTER_DIR/compose.yml" ] \
    || die "no docker-compose.yml in $ROUTER_DIR (set ROUTER_DIR)"
}

case "${1:-}" in
  install)
    need_compose
    [ -d "$ROUTER_DIR/data" ] || die "$ROUTER_DIR/data does not exist - start 9router once first"
    mkdir -p "$PATCH_DIR"
    cp "$(dirname "$0")/patch/apply.mjs" "$PATCH_DIR/apply.mjs"
    echo "installed $PATCH_DIR/apply.mjs"
    # Optional companion: strips non-standard "rtN.N." reasoning prefixes
    # (Subquadratic). apply.mjs auto-loads it only if it sits next to it.
    if [ -f "$(dirname "$0")/patch/apply-subq-reasoning.mjs" ]; then
      cp "$(dirname "$0")/patch/apply-subq-reasoning.mjs" "$PATCH_DIR/apply-subq-reasoning.mjs"
      echo "installed $PATCH_DIR/apply-subq-reasoning.mjs (optional companion)"
    fi
    echo
    echo "Now set this entrypoint in your compose service, then recreate:"
    echo
    echo '  entrypoint: ["/bin/sh", "-c", "node /app/data/patch/apply.mjs; exec node custom-server.js"]'
    echo
    echo "  docker compose up -d --force-recreate $CONTAINER"
    echo
    echo "NOTE: 'docker compose restart' will NOT revert a patch (the container's"
    echo "writable layer persists). Always use --force-recreate to toggle it."
    echo
    echo "Host-specific extras are NOT installed by this script. See patch/extras/"
    echo "(e.g. apply-odai.mjs, an OpenDesign.ai 'odai' provider patch); invoke them"
    echo "from your own entrypoint line: node /app/data/patch/apply-odai.mjs"
    ;;

  status)
    command -v docker >/dev/null 2>&1 || die "docker CLI not found - is docker installed and on PATH?"
    docker info >/dev/null 2>&1 || die "cannot reach the docker daemon - is it running?"
    docker inspect "$CONTAINER" >/dev/null 2>&1 || die "container $CONTAINER not found"
    [ "$(docker inspect "$CONTAINER" --format '{{.State.Running}}' 2>/dev/null)" = "true" ] \
      || die "container $CONTAINER is not running - start it first (docker compose up -d $CONTAINER)"
    echo "image:       $(docker inspect "$CONTAINER" --format '{{.Config.Image}}' 2>/dev/null || echo '?')"
    echo "app version: $(docker exec "$CONTAINER" node -e 'console.log(require("/app/package.json").version)' 2>/dev/null || echo '?')"
    echo -n "latest cot-patch log: "
    if ! log_out=$(docker logs --tail 500 "$CONTAINER" 2>&1); then
      echo '(could not read container logs - check docker)'
    else
      boot_line=$(printf '%s\n' "$log_out" | grep 'cot-patch' | tail -n 1 || true)
      if [ -n "$boot_line" ]; then echo "$boot_line"; else echo '(no cot-patch line in last 500 log lines - it may have scrolled; check: docker logs '"$CONTAINER"' | grep cot-patch)'; fi
    fi
    # Locate the chunk(s) that actually contain the gate (version-agnostic, same
    # approach as patch/apply.mjs, which only walks .js files): the fixed
    # substring below appears in both the stock and patched forms of the gate
    # expression. Report every match so a mixed state is visible instead of
    # judging the whole container from one arbitrary file.
    gate_probe_failed=0
    # `; :` makes the remote shell succeed whenever it actually runs, so a
    # non-zero docker exec status means the probe itself failed rather than
    # grep simply finding no gate chunk.
    if ! gates="$(docker exec "$CONTAINER" sh -c "grep -rlF '?.quirks?.reasoningAliasFields' /app/.next/server 2>/dev/null | grep '\.js$'; :" 2>/dev/null)"; then
      gate_probe_failed=1
      gates=""
    fi
    unpatched=0; patched=0; unreadable=0
    if [ "$gate_probe_failed" -eq 1 ]; then
      echo "gate chunk:  ?"
      echo "chunk md5:   ?"
      echo "state:       UNKNOWN (gate probe failed - check docker exec)"
    elif [ -z "$gates" ]; then
      echo "gate chunk:  ?"
      echo "chunk md5:   ?"
      echo "state:       UNKNOWN (gate chunk not found)"
    else
      while IFS= read -r gate; do
        [ -n "$gate" ] || continue
        md5="$(docker exec "$CONTAINER" md5sum "$gate" 2>/dev/null | cut -d' ' -f1 || true)"
        echo "gate chunk:  $gate"
        echo "chunk md5:   ${md5:-?}"
        if [ "$md5" = "$ORIG_MD5" ]; then
          unpatched=$((unpatched + 1))
        elif [ -n "$md5" ]; then
          patched=$((patched + 1))
        else
          unreadable=$((unreadable + 1))
        fi
      done <<< "$gates"
      if [ "$unpatched" -gt 0 ] && [ "$patched" -eq 0 ] && [ "$unreadable" -eq 0 ]; then
        echo "state:       UNPATCHED (gate chunk matches stock v0.6.3 md5)"
      elif [ "$patched" -gt 0 ] && [ "$unpatched" -eq 0 ] && [ "$unreadable" -eq 0 ]; then
        echo "state:       PATCHED or image changed (not the stock md5)"
      elif [ "$patched" -eq 0 ] && [ "$unpatched" -eq 0 ]; then
        echo "state:       UNKNOWN (gate chunk found, md5 unavailable)"
      else
        echo "state:       MIXED (${unpatched} unpatched, ${patched} patched/changed, ${unreadable} md5 unavailable)"
      fi
    fi
    ;;

  restore)
    if docker exec "$CONTAINER" rm -f /app/data/patch/apply.mjs /app/data/patch/apply-subq-reasoning.mjs 2>/dev/null; then
      echo "removed patch script."
    else
      echo "warning: could not remove the in-container copy /app/data/patch/apply.mjs (is $CONTAINER running?)" >&2
      echo "the patch will re-apply on the next start unless it is removed." >&2
      echo "start the container and re-run: $0 restore" >&2
    fi
    rm -f "$PATCH_DIR/apply.mjs" "$PATCH_DIR/apply-subq-reasoning.mjs" 2>/dev/null || true
    rmdir "$PATCH_DIR" 2>/dev/null || true
    echo "Restore the previous entrypoint line in compose, then:"
    echo "  docker compose up -d --force-recreate $CONTAINER"
    echo "(restart alone is not enough - the writable layer keeps the patched chunk)"
    ;;

  *)
    sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
