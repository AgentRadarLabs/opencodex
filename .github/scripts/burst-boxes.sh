#!/usr/bin/env bash
# Reconciler for the fork's CI boxes (AgentRadarLabs/opencodex). Run by .github/workflows/burst-boxes.yml.
# Keeps MAX_BOXES cax21 boxes while fork CI runs are active, none otherwise. Needs bash, curl, jq.
# Env in: HCLOUD_TOKEN (fork Hetzner project), GH_TOKEN (GITHUB_TOKEN, actions: read),
#         GH_ADMIN_TOKEN (app installation token, administration: write, for runner registration/removal).
# Env in (workflow): CI_RUNNER_MODE ("own" lets boxes be created; anything else deletes them all).
# Env for tests only: HCLOUD_API, GH_API, BURST_NOW (epoch), PER_PAGE.
set -euo pipefail

MAX_BOXES=2
SERVER_TYPE=cax21
LOCATION=hel1
IMAGE=ubuntu-24.04
LABEL_KEY=fork-ci-box
LABEL_VAL=1
FIREWALL_NAME=agentradar-ci-fork-burst
LEAK_HOURS=6
HARD_HOURS=12      # a box past LEAK_HOURS with a busy runner is kept until this age
SETUP_MINUTES=20  # a box older than this with no runner of its name registered is dead
REPO=AgentRadarLabs/opencodex
NAME_PREFIX=fork-ci-box-
CONTROLLER_NAME=agentradar-ci-controller
RUNNER_LABELS=hz-burst,hz-ephemeral
WORKFLOWS=(ci.yml fork-release.yml)
RUNS_PER_PAGE=50
MAX_PAGES=40

# Runner pin (same release and linux-arm64 sha256 as infra/environments/ci-burst/scripts/startup-arm64.sh in agentradar-liza).
# Boxes are refused while RUNNER_SHA256 is not a 64-char hex digest.
RUNNER_VERSION=2.337.0
RUNNER_SHA256=9b1dc70626422526e3c94767cf024896beb15da5342a3f4819bf2feac13e0393

HCLOUD_API=${HCLOUD_API:-https://api.hetzner.cloud/v1}
GH_API=${GH_API:-https://api.github.com}
PER_PAGE=${PER_PAGE:-50}
NOW=${BURST_NOW:-$(date +%s)}
TPL=${CLOUD_INIT_TPL:-$(dirname "${BASH_SOURCE[0]}")/burst-boxes.cloud-init.tpl}

die() { echo "burst-boxes: $*" >&2; exit 1; }
log() { echo "burst-boxes: $*"; }

for t in HCLOUD_TOKEN GH_TOKEN GH_ADMIN_TOKEN; do
  [ -n "${!t:-}" ] || die "$t is not set"
  [[ ${!t} =~ ^[A-Za-z0-9._~+/=-]+$ ]] || die "$t has unexpected characters"
done
command -v jq >/dev/null || die "jq is missing"
command -v curl >/dev/null || die "curl is missing"

umask 077
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
# curl config files keep the tokens out of argv
printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "$HCLOUD_TOKEN" > "$TMP/hc.cfg"
printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/vnd.github+json"\nheader = "X-GitHub-Api-Version: 2022-11-28"\nheader = "User-Agent: burst-boxes"\n' "$GH_TOKEN" > "$TMP/gh.cfg"
printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/vnd.github+json"\nheader = "X-GitHub-Api-Version: 2022-11-28"\nheader = "User-Agent: burst-boxes"\n' "$GH_ADMIN_TOKEN" > "$TMP/ghadmin.cfg"

CREATED=0
DELETED=0
WRITES=0
SEEN_WRITES=0
: > "$TMP/deleted_names"

# http KIND(hc|gh|ghadmin) METHOD URL [BODYFILE]: sets HTTP_CODE, body in $TMP/resp
http() {
  local kind=$1 method=$2 url=$3 body=${4:-}
  local args=(-sS --connect-timeout 10 --max-time 60 -K "$TMP/$kind.cfg" -X "$method" -o "$TMP/resp" -w '%{http_code}')
  [ -z "$body" ] || args+=(--data-binary "@$body")
  : > "$TMP/resp"
  HTTP_CODE=$(curl "${args[@]}" "$url") || die "curl failed: $method ${url%%\?*}"
}
# want REGEX WHAT: die unless the last status matches; prints the API message (never the body)
want() {
  [[ $HTTP_CODE =~ $1 ]] && return 0
  local msg
  msg=$(jq -r '(.message // .error.message // "") | .[0:200]' "$TMP/resp" 2>/dev/null || true)
  die "$2 failed: HTTP $HTTP_CODE ${msg}"
}

# hc_list PATH KEY JQPROJ: all items of a Hetzner list call, as a JSON array on stdout
hc_list() {
  local path=$1 key=$2 proj=${3:-.} page=1 sep='?' out next
  [[ $path == *\?* ]] && sep='&'
  out=$(mktemp "$TMP/pg.XXXXXX")
  while :; do
    http hc GET "$HCLOUD_API$path${sep}per_page=$PER_PAGE&page=$page"
    want '^200$' "GET ${path%%\?*}"
    jq -c ".$key[] | $proj" "$TMP/resp" >> "$out"
    next=$(jq -r '.meta.pagination.next_page // empty' "$TMP/resp")
    [ -n "$next" ] || break
    page=$next
    [ "$page" -le "$MAX_PAGES" ] || die "too many pages for ${path%%\?*}"
  done
  jq -s '.' "$out"
}
# gh_list KIND PATH KEY JQPROJ: same for GitHub (pages end on a short page)
gh_list() {
  local kind=$1 path=$2 key=$3 proj=${4:-.} page=1 sep='?' out n
  [[ $path == *\?* ]] && sep='&'
  out=$(mktemp "$TMP/pg.XXXXXX")
  while :; do
    http "$kind" GET "$GH_API$path${sep}per_page=$PER_PAGE&page=$page"
    want '^200$' "GET ${path%%\?*}"
    jq -c ".$key[] | $proj" "$TMP/resp" >> "$out"
    n=$(jq ".$key | length" "$TMP/resp")
    [ "$n" -ge "$PER_PAGE" ] || break
    page=$((page + 1))
    [ "$page" -le "$MAX_PAGES" ] || die "too many pages for ${path%%\?*}"
  done
  jq -s '.' "$out"
}

refresh_servers() {
  hc_list /servers servers '{id,name,created,labels:(.labels // {})}' > "$TMP/servers.json"
  if jq -e --arg c "$CONTROLLER_NAME" 'any(.[]; .name == $c)' "$TMP/servers.json" >/dev/null; then
    die "the Hetzner token can see $CONTROLLER_NAME (the paperclip project): wrong project token, refusing to act"
  fi
  jq -c --arg k "$LABEL_KEY" --arg v "$LABEL_VAL" \
    '[.[] | select(.labels[$k] == $v)] | sort_by(.created, .id)' "$TMP/servers.json" > "$TMP/boxes.json"
  SEEN_WRITES=$WRITES
}
# re-read the servers only when this run changed them
refresh_if_changed() {
  [ "$WRITES" -eq "$SEEN_WRITES" ] || refresh_servers
}
box_count() { jq 'length' "$TMP/boxes.json"; }

delete_server() { # id name
  http hc DELETE "$HCLOUD_API/servers/$1"
  want '^(200|404)$' "DELETE server $2"
  WRITES=$((WRITES + 1))
  [ "$HTTP_CODE" != 200 ] || { DELETED=$((DELETED + 1)); log "deleted server $2"; }
  printf '%s\n' "$2" >> "$TMP/deleted_names"
}
delete_runner() { # id name
  http ghadmin DELETE "$GH_API/repos/$REPO/actions/runners/$1"
  case $HTTP_CODE in
    204) log "removed runner $2" ;;
    404) ;;
    422) log "runner $2 is busy, left for the next run" ;;
    *) want '^204$' "DELETE runner $2" ;;
  esac
}

# One list call per workflow, no status filter (one snapshot): active = runs whose status is not "completed".
# A workflow file the repo does not have (404) counts 0; any other error dies.
count_active() {
  local wf n total=0
  for wf in "${WORKFLOWS[@]}"; do
    http gh GET "$GH_API/repos/$REPO/actions/workflows/$wf/runs?per_page=$RUNS_PER_PAGE"
    if [ "$HTTP_CODE" = 404 ]; then
      log "workflow $wf not found, counted 0" >&2
      continue
    fi
    want '^200$' "GET workflow $wf runs"
    n=$(jq '[.workflow_runs[] | select(.status != "completed")] | length' "$TMP/resp")
    total=$((total + n))
  done
  echo "$total"
}

create_boxes() { # n
  local n=$1 i fw_id reg ud name body base
  [[ $RUNNER_SHA256 =~ ^[0-9a-f]{64}$ ]] || die "RUNNER_SHA256 is not set to a 64-char sha256: refusing to create boxes (pin it in burst-boxes.sh)"
  [ -f "$TPL" ] || die "cloud-init template not found"
  hc_list "/firewalls?name=$FIREWALL_NAME" firewalls '{id,name}' > "$TMP/fw.json"
  fw_id=$(jq -r --arg n "$FIREWALL_NAME" '[.[] | select(.name == $n)][0].id // empty' "$TMP/fw.json")
  [ -n "$fw_id" ] || die "firewall $FIREWALL_NAME not found in the fork project"
  http ghadmin POST "$GH_API/repos/$REPO/actions/runners/registration-token"
  want '^201$' "POST registration-token"
  reg=$(jq -er '.token' "$TMP/resp") || die "registration token missing in the answer"
  [[ $reg =~ ^[A-Za-z0-9_-]+$ ]] || die "registration token has unexpected characters"
  base=$NOW
  for i in $(seq 1 "$n"); do
    name="${NAME_PREFIX}${base}-${i}"
    ud=$(<"$TPL")
    ud=${ud//@REG_TOKEN@/$reg}
    ud=${ud//@SERVER_NAME@/$name}
    ud=${ud//@REPO@/$REPO}
    ud=${ud//@RUNNER_VERSION@/$RUNNER_VERSION}
    ud=${ud//@RUNNER_SHA256@/$RUNNER_SHA256}
    ud=${ud//@RUNNER_LABELS@/$RUNNER_LABELS}
    printf '%s\n' "$ud" > "$TMP/userdata"
    jq -n --arg name "$name" --arg type "$SERVER_TYPE" --arg loc "$LOCATION" --arg img "$IMAGE" \
      --arg lk "$LABEL_KEY" --arg lv "$LABEL_VAL" --argjson fw "$fw_id" --rawfile ud "$TMP/userdata" \
      '{name:$name, server_type:$type, location:$loc, image:$img, labels:{($lk):$lv}, firewalls:[{firewall:$fw}],
        user_data:$ud, start_after_create:true}' > "$TMP/create.json"
    http hc POST "$HCLOUD_API/servers" "$TMP/create.json"
    want '^201$' "POST server $name"
    CREATED=$((CREATED + 1))
    WRITES=$((WRITES + 1))
    log "created server $name"
  done
  rm -f "$TMP/userdata" "$TMP/create.json"
}

# 2. servers (+ wrong-project guard) and runners
refresh_servers
BEFORE=$(box_count)
gh_list ghadmin "/repos/$REPO/actions/runners" runners '{id,name,status,busy}' > "$TMP/runners.json"

# 6. guards that run before (and without) counting runs:
#  - older than LEAK_HOURS: deleted, unless its runner is busy (kept until HARD_HOURS)
#  - older than SETUP_MINUTES with no runner of its name registered: setup failed, it must not hold a slot
mapfile -t doomed < <(jq -r --argjson now "$NOW" --argjson leak "$((LEAK_HOURS * 3600))" --argjson hard "$((HARD_HOURS * 3600))" \
  --argjson setup "$((SETUP_MINUTES * 60))" --slurpfile rn "$TMP/runners.json" \
  '.[] | ($now - (.created | sub("\\+00:00$"; "Z") | sub("\\.[0-9]+"; "") | fromdateiso8601)) as $age
   | .name as $n | ($rn[0] | map(select(.name == $n)) | first // null) as $r
   | if $age > $hard then "\(.id) \(.name) older than \($hard / 3600 | floor) h, deleted"
     elif $age > $leak and ($r != null and $r.busy == true) then "\(.id) \(.name) KEEP older than \($leak / 3600 | floor) h but its runner is busy"
     elif $age > $leak then "\(.id) \(.name) older than \($leak / 3600 | floor) h, deleted"
     elif $age > $setup and $r == null then "\(.id) \(.name) never registered"
     else empty end' "$TMP/boxes.json")
for d in "${doomed[@]}"; do
  id=${d%% *}; rest=${d#* }; name=${rest%% *}; why=${rest#* }
  case $why in
    KEEP*) log "box $name ${why#KEEP }, kept" ;;
    "never registered") log "box $name never registered"; delete_server "$id" "$name" ;;
    *) log "box $name $why"; delete_server "$id" "$name" ;;
  esac
done
refresh_if_changed

# 1. active fork CI runs (only when boxes may be wanted)
MODE=${CI_RUNNER_MODE:-}
ACTIVE=0
if [ "$MODE" = own ]; then
  ACTIVE=$(count_active)
else
  log "CI_RUNNER_MODE is not own: no boxes wanted, existing ones are removed"
fi

# 3. desired
DESIRED=0
[ "$MODE" = own ] && [ "$ACTIVE" -gt 0 ] && DESIRED=$MAX_BOXES

# 4/5. create or delete
CUR=$(box_count)
if [ "$DESIRED" -eq 0 ]; then
  mapfile -t all < <(jq -r '.[] | "\(.id) \(.name)"' "$TMP/boxes.json")
  if [ "${#all[@]}" -gt 0 ]; then
    for l in "${all[@]}"; do delete_server "${l%% *}" "${l#* }"; done
  fi
elif [ "$CUR" -lt "$DESIRED" ]; then
  create_boxes "$((DESIRED - CUR))"
fi

# race trim: never more than MAX_BOXES, the newest go first
refresh_if_changed
if [ "$(box_count)" -gt "$MAX_BOXES" ]; then
  mapfile -t extra < <(jq -r --argjson m "$MAX_BOXES" '.[$m:] | .[] | "\(.id) \(.name)"' "$TMP/boxes.json")
  for l in "${extra[@]}"; do delete_server "${l%% *}" "${l#* }"; done
  refresh_if_changed
fi
AFTER=$(box_count)

# 5. runners: all fork-ci-box-* when no box is wanted, runners of servers deleted now, offline ones without a server
mapfile -t gone < <(jq -r --arg p "$NAME_PREFIX" --argjson all "$([ "$DESIRED" -eq 0 ] && echo true || echo false)" \
  --slurpfile live "$TMP/servers.json" --rawfile dead "$TMP/deleted_names" \
  '($live[0] | map(.name)) as $names | ($dead | split("\n")) as $dn
   | .[] | select(.name | startswith($p))
   | . as $r | select($all or ($dn | any(. == $r.name)) or ($r.status == "offline" and (($names | any(. == $r.name)) | not)))
   | "\(.id) \(.name)"' "$TMP/runners.json")
if [ "${#gone[@]}" -gt 0 ]; then
  for l in "${gone[@]}"; do delete_runner "${l%% *}" "${l#* }"; done
fi

echo "burst-boxes active=$ACTIVE boxes=$BEFORE->$AFTER created=$CREATED deleted=$DELETED"
