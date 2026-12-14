#!/usr/bin/env bash
# Phases of the one-time hosted run (#318): w8.sh build|dry-run|secrets-gen|deploy|run|burst|teardown.
# deploy and teardown read ~/.config/restact-w8.env, in a subshell; no other phase does. Every Node, npm and wrangler
# process runs under one memory, task and time cap. Run it with Node 22.18 or later first on PATH.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
phases="build dry-run secrets-gen deploy run burst teardown"

usage() {
  echo "usage: w8.sh <phase>, one of: ${phases// /, }" >&2
  exit 2
}
[[ $# -eq 1 ]] || usage
case " $phases " in *" $1 "*) ;; *) usage ;; esac
phase=$1

# A command that runs more than a moment never runs outside the cap.
guard() {
  local secs=$1
  shift
  systemd-run --user --scope -q -p MemoryMax=2G -p MemorySwapMax=0 -p TasksMax=256 timeout "$secs" "$@"
}
# The phases that never need an account credential also never inherit one.
clean() {
  (
    unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID W8_TENANT_ROOT
    "$@"
  )
}

scratch=${W8_SCRATCH:-}
need_scratch() {
  [[ -n $scratch ]] || {
    echo "w8.sh: set W8_SCRATCH to the scratch directory" >&2
    exit 1
  }
}
export WRANGLER_SEND_METRICS=false
config_dir=$HOME/.config
run_file=$config_dir/restact-w8-run.env

# The Cloudflare API, with the token read from stdin so it is in no argument list.
api() {
  # shellcheck disable=SC2154 # both come from the env file the calling subshell sourced
  curl -fsS --max-time 60 -H @- "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1" <<<"Authorization: Bearer $CLOUDFLARE_API_TOKEN"
}
# Only the names this run created are ever shown.
w8_names() {
  grep -o 'restact-w8-[A-Za-z0-9_-]*' | sort -u || true
}

random_key() {
  head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'
}

phase_build() {
  need_scratch
  local run_date=${W8_RUN_DATE:-}
  [[ -n $run_date ]] || run_date=$(date -u +%F)
  clean guard 900 node "$here/build.ts" --out "$scratch" --run-date "$run_date"
}

phase_dry_run() {
  need_scratch
  export WRANGLER_LOG_PATH=$scratch/wrangler-logs
  cd "$scratch"
  local n
  for n in executor probe front; do
    clean guard 300 "$scratch/node_modules/.bin/wrangler" deploy --dry-run --config "wrangler.$n.jsonc" --outdir "dry-run/$n"
  done
}

phase_secrets_gen() {
  local env_file=$config_dir/restact-w8.env
  if [[ -e $env_file || -e $run_file ]]; then
    echo "w8.sh: a secrets file exists already; remove both before generating again" >&2
    exit 1
  fi
  umask 077
  mkdir -p "$config_dir"
  local gate root
  gate=$(random_key)
  root=$(random_key)
  printf 'W8_GATE=%s\nW8_TENANT_ROOT=%s\n' "$gate" "$root" >"$env_file"
  printf 'W8_GATE=%s\n' "$gate" >"$run_file"
  chmod 600 "$env_file" "$run_file"
  echo "wrote $env_file and $run_file (mode 0600)"
  echo "add CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID to $env_file by hand"
}

phase_deploy() {
  need_scratch
  export WRANGLER_LOG_PATH=$scratch/wrangler-logs
  # For a wrangler that refuses "exports": W8_MIGRATIONS=1 rewrites the three configs before anything is deployed.
  if [[ ${W8_MIGRATIONS:-} == 1 ]]; then
    clean guard 120 node "$here/build.ts" --out "$scratch" --migrations
  fi
  (
    set -a
    # shellcheck source=/dev/null
    . "$HOME/.config/restact-w8.env"
    set +a
    cd "$scratch"
    wrangler=("$scratch/node_modules/.bin/wrangler")
    existing=$(api workers/scripts)
    if grep -q 'restact-w8-' <<<"$existing"; then
      echo "deploy refused: a restact-w8-* script exists; run teardown first" >&2
      exit 1
    fi
    guard 600 "${wrangler[@]}" deploy --config wrangler.probe.jsonc
    guard 600 "${wrangler[@]}" deploy --config wrangler.executor.jsonc
    front_out=$(guard 600 "${wrangler[@]}" deploy --config wrangler.front.jsonc)
    printf '%s\n' "$front_out"
    # The gate and the tenant root go in last: a front without them answers 404 to everything.
    # A here-string keeps the values out of the argument list and cannot break a pipe the command never reads.
    # shellcheck disable=SC2154 # set by the sourced env file
    guard 300 "${wrangler[@]}" secret bulk --config wrangler.front.jsonc <<<"{\"W8_GATE\":\"$W8_GATE\",\"W8_TENANT_ROOT\":\"$W8_TENANT_ROOT\"}"
    url=$(grep -o 'https://restact-w8-front[A-Za-z0-9.-]*workers\.dev' <<<"$front_out" | head -n 1 || true)
    if [[ -n $url && -f $run_file ]]; then
      umask 077
      { grep -v '^W8_FRONT_URL=' "$run_file" || true; } >"$run_file.new"
      printf 'W8_FRONT_URL=%s\n' "$url" >>"$run_file.new"
      mv "$run_file.new" "$run_file"
    else
      echo "w8.sh: add W8_FRONT_URL=<the front URL above> to $run_file" >&2
    fi
  )
}

phase_run() {
  need_scratch
  local out=${W8_OUT:-$scratch/results}
  mkdir -p "$out"
  clean guard 7200 node "$here/run.ts" --phase "$1" --out "$out" --env-file "$run_file"
}

phase_teardown() {
  need_scratch
  export WRANGLER_LOG_PATH=$scratch/wrangler-logs
  (
    set -a
    # shellcheck source=/dev/null
    . "$HOME/.config/restact-w8.env"
    set +a
    cd "$scratch"
    failed=0
    for n in front executor probe; do
      guard 300 "$scratch/node_modules/.bin/wrangler" delete --config "wrangler.$n.jsonc" --force || failed=1
    done
    echo "scripts left:"
    api workers/scripts | w8_names
    echo "Durable Object namespaces left:"
    api workers/durable_objects/namespaces | w8_names
    exit "$failed"
  )
}

case $phase in
  build) phase_build ;;
  dry-run) phase_dry_run ;;
  secrets-gen) phase_secrets_gen ;;
  deploy) phase_deploy ;;
  run | burst) phase_run "$phase" ;;
  teardown) phase_teardown ;;
  *) usage ;;
esac
