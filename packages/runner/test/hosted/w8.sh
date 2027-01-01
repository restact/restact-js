#!/usr/bin/env bash
# Phases of the one-time hosted run (#318): w8.sh build|dry-run|secrets-gen|deploy|run|burst|teardown.
# deploy reads ~/.config/restact-w8.env (the operator's token file) and restact-w8-secrets.env, teardown only the token file,
# each in a subshell; no other phase does. The kit never writes the token file. Every Node, npm and wrangler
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
token_file=$config_dir/restact-w8.env
secrets_file=$config_dir/restact-w8-secrets.env

# The Cloudflare API, with the token read from stdin so it is in no argument list.
api() {
  # shellcheck disable=SC2154 # both come from the env file the calling subshell sourced
  curl -fsS --max-time 60 -H @- "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1" <<<"Authorization: Bearer $CLOUDFLARE_API_TOKEN"
}
# Only the names this run created are ever shown.
w8_names() {
  grep -o 'restact-w8-[A-Za-z0-9_-]*' | sort -u || true
}

# An env file is sourced, so first refuse anything bash would run or complain about by echoing it: a hand edit can leave a
# stray parenthesis, quote or space after a token. A line is NAME=VALUE or export NAME=VALUE, the value only characters bash
# leaves alone (no whitespace, quotes, $, backtick, backslash, semicolon or brackets). The mode must be 0600. Only line numbers are shown, never a value.
check_env_file() {
  local file=$1 bad mode expected=600
  [[ -f $file ]] || {
    echo "w8.sh: $file is missing" >&2
    return 1
  }
  # BSD stat splits the special bits from the low nine permission bits. GNU stat
  # (also available on macOS) includes both in %a.
  if [[ $OSTYPE == darwin* ]] && ! stat --version >/dev/null 2>&1; then
    mode=$(stat -f '%OMp%OLp' "$file") || return 1
    expected=0600
  else
    mode=$(stat -c %a "$file") || return 1
  fi
  [[ $mode == "$expected" ]] || {
    echo "w8.sh: $file must be mode 0600" >&2
    return 1
  }
  # A check that cannot run is a refusal: an empty list of bad lines must not stand in for it.
  bad=$(awk '
    /^[[:space:]]*(#.*)?$/ { next }
    { v = $0 }
    !sub(/^(export )?[A-Z_][A-Z0-9_]*=/, "", v) || v !~ /^[A-Za-z0-9_+\/=.:@,%-]*$/ { printf "%s ", NR }
  ' "$file") || return 1
  [[ -z $bad ]] || {
    echo "w8.sh: $file: line(s) ${bad% } are not NAME=VALUE or export NAME=VALUE" >&2
    return 1
  }
}

# The page count of a listing, read from the parsed answer. An answer without it is an error: a count that was never read
# must not pass for one page.
total_pages() {
  clean guard 30 node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let n;
      try {
        n = JSON.parse(s).result_info.total_pages;
      } catch {}
      if (!Number.isSafeInteger(n) || n < 1) process.exit(1);
      console.log(n);
    });'
}

# Every restact-w8-* name in a listing, each once. A paged listing is followed to its last page; a failed call fails the listing.
list_names() {
  local path=$1 paged=$2 page=1 pages body names=""
  while :; do
    if [[ $paged == paged ]]; then
      body=$(api "$path?page=$page&per_page=100") || return 1
    else
      body=$(api "$path") || return 1
    fi
    names+=$(w8_names <<<"$body")$'\n'
    [[ $paged == paged ]] || break
    pages=$(total_pages <<<"$body") || return 1
    # The page count caps the loop even if the API keeps reporting more.
    ((pages > page && page < 50)) || break
    page=$((page + 1))
  done
  sort -u <<<"$names" | sed '/^$/d'
}

random_key() {
  head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n'
}

# The day the run starts, UTC: W8_RUN_DATE when set. W8_UNTIL follows it.
run_date() {
  if [[ -n ${W8_RUN_DATE:-} ]]; then
    echo "$W8_RUN_DATE"
  else
    date -u +%F
  fi
}

phase_build() {
  need_scratch
  local day
  day=$(run_date)
  clean guard 900 node "$here/build.ts" --out "$scratch" --run-date "$day"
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
  if [[ -e $secrets_file || -e $run_file ]]; then
    echo "w8.sh: a secrets file exists already; remove both before generating again" >&2
    exit 1
  fi
  umask 077
  mkdir -p "$config_dir"
  local gate root
  gate=$(random_key)
  root=$(random_key)
  printf 'W8_GATE=%s\nW8_TENANT_ROOT=%s\n' "$gate" "$root" >"$secrets_file"
  printf 'W8_GATE=%s\n' "$gate" >"$run_file"
  chmod 600 "$secrets_file" "$run_file"
  echo "wrote $secrets_file and $run_file (mode 0600)"
  echo "the token file $token_file is yours: CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, mode 0600; this kit never writes it"
}

phase_deploy() {
  need_scratch
  check_env_file "$token_file" || exit 1
  check_env_file "$secrets_file" || exit 1
  export WRANGLER_LOG_PATH=$scratch/wrangler-logs
  # The expiry follows the day of the deploy, not of the build, so the burst a day later is inside it.
  local day
  day=$(run_date)
  clean guard 120 node "$here/build.ts" --out "$scratch" --stamp --run-date "$day"
  # For a wrangler that refuses "exports": W8_MIGRATIONS=1 rewrites the three configs before anything is deployed.
  if [[ ${W8_MIGRATIONS:-} == 1 ]]; then
    clean guard 120 node "$here/build.ts" --out "$scratch" --migrations
  fi
  (
    set -a
    # shellcheck source=/dev/null
    . "$config_dir/restact-w8.env"
    # shellcheck source=/dev/null
    . "$config_dir/restact-w8-secrets.env"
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
    unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID W8_GATE W8_TENANT_ROOT
  )
}

phase_run() {
  need_scratch
  local out=${W8_OUT:-$scratch/results}
  mkdir -p "$out"
  # 120 requests at 180 s each and a 70 s pause before each of at most 60 retries: 25,800 s. The results are written after every
  # attempt, so even the cap costs nothing already finished.
  clean guard 26000 node "$here/run.ts" --phase "$1" --out "$out" --env-file "$run_file"
}

phase_teardown() {
  need_scratch
  export WRANGLER_LOG_PATH=$scratch/wrangler-logs
  check_env_file "$token_file" || exit 1
  (
    set -a
    # shellcheck source=/dev/null
    . "$config_dir/restact-w8.env"
    set +a
    cd "$scratch"
    failed=0
    for n in front executor probe; do
      guard 300 "$scratch/node_modules/.bin/wrangler" delete --config "wrangler.$n.jsonc" --force || failed=1
    done
    echo "scripts left:"
    list_names workers/scripts plain || failed=1
    echo "Durable Object namespaces left:"
    list_names workers/durable_objects/namespaces paged || failed=1
    unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
    # The token file is the operator's: it goes after the token is revoked, not before.
    echo "now revoke the API token, then remove $secrets_file and $run_file"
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
