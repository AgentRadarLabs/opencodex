#!/usr/bin/env bash
# Offline tests for burst-boxes.sh: a fake `curl` on PATH serves fixture JSON per URL and method, logs the calls, no network.
# Run: bash .github/scripts/burst-boxes.check.sh   (needs bash, jq; python3 with yaml is optional)
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
SCRIPT=$HERE/burst-boxes.sh
TPL=$HERE/burst-boxes.cloud-init.tpl
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
BIN=$WORK/bin
mkdir -p "$BIN"

T_HC=hcstubtoken0001
T_GH=ghstubtoken0002
T_GHA=ghadminstubtoken0003
T_REG=REGSTUBtoken0004
NOW=1800000000

# ---- fake curl ----
cat > "$BIN/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
M=GET out=/dev/null cfg='' data='' url=''
echo "$*" >> "$FIX/argv.log"
while [ $# -gt 0 ]; do
  case $1 in
    -X) M=$2; shift 2 ;;
    -o) out=$2; shift 2 ;;
    -w) shift 2 ;;
    -K) cfg=$2; shift 2 ;;
    --data-binary) data=${2#@}; shift 2 ;;
    --connect-timeout|--max-time) shift 2 ;;
    -sS|-s|-S) shift ;;
    -*) echo "stub curl: unknown flag $1" >&2; exit 2 ;;
    *) url=$1; shift ;;
  esac
done
reply() { printf '%s' "$2" > "$out"; printf '%s' "$1"; exit 0; }
path=${url#http://hcloud.test/v1}; kind=hc
if [ "$path" = "$url" ]; then path=${url#http://gh.test}; kind=gh; fi
[ "$path" != "$url" ] || reply 000 ''
echo "$M $path" >> "$FIX/calls.log"
if [ -f "$FIX/fail" ] && grep -qE "$(cat "$FIX/fail")" <<<"$M $path"; then reply 500 '{"message":"boom"}'; fi
need() { grep -q "Bearer $1\"" "$cfg" || reply 401 '{"message":"bad token"}'; }
page_of() { # file page per_page key -> JSON
  jq -c --argjson p "$2" --argjson n "$3" --arg k "$4" \
    '{($k): .[($p-1)*$n : $p*$n], meta:{pagination:{page:$p, next_page:(if $p*$n < length then $p+1 else null end)}}}' "$1"
}
q() { sed -n "s/.*[?&]$1=\([^&]*\).*/\1/p" <<<"$path"; }
nextid() { local n; n=$(cat "$FIX/next_id"); echo $((n + 1)) > "$FIX/next_id"; echo "$n"; }
if [ "$kind" = hc ]; then
  need "$STUB_HC"
  case "$M $path" in
    "GET /servers?"*) reply 200 "$(page_of "$FIX/servers.json" "$(q page)" "$(q per_page)" servers)" ;;
    "GET /firewalls?"*)
      jq -c --arg n "$(q name)" '[.[] | select(.name == $n)]' "$FIX/firewalls.json" > "$FIX/fw.sel"
      reply 200 "$(page_of "$FIX/fw.sel" "$(q page)" "$(q per_page)" firewalls)" ;;
    "POST /servers")
      n=$(nextid); cp "$data" "$FIX/post.$n.json"
      jq -c --argjson id "$n" --arg now "$(date -u -d "@$BURST_NOW" +%Y-%m-%dT%H:%M:%S+00:00)" \
        '{id:$id, name, created:$now, labels}' "$data" > "$FIX/new.json"
      jq --slurpfile s "$FIX/new.json" '. + $s' "$FIX/servers.json" > "$FIX/servers.tmp" && mv "$FIX/servers.tmp" "$FIX/servers.json"
      if [ -s "$FIX/race_extra" ]; then   # another reconciler's box lands after ours
        e=$(nextid)
        jq --argjson id "$e" --arg now "$(date -u -d "@$((BURST_NOW + 1))" +%Y-%m-%dT%H:%M:%S+00:00)" \
          '. + [{id:$id, name:"fork-ci-box-other-1", created:$now, labels:{"fork-ci-box":"1"}}]' "$FIX/servers.json" > "$FIX/servers.tmp" && mv "$FIX/servers.tmp" "$FIX/servers.json"
        echo "$e" > "$FIX/extra_id"; : > "$FIX/race_extra"
      fi
      reply 201 "$(jq -c '{server:{id:.id}}' "$FIX/new.json")" ;;
    "DELETE /servers/"*)
      id=${path##*/}
      jq --argjson id "$id" 'map(select(.id != $id))' "$FIX/servers.json" > "$FIX/servers.tmp" && mv "$FIX/servers.tmp" "$FIX/servers.json"
      reply 200 '{"action":{}}' ;;
  esac
else
  case "$path" in
    /repos/AgentRadarLabs/opencodex/actions/workflows/*/runs?*)
      need "$STUB_GH"
      p=${path#*/workflows/}; wf=${p%%/*}
      if [ -f "$FIX/wf404" ] && grep -qxF "$wf" "$FIX/wf404"; then reply 404 '{"message":"Not Found"}'; fi
      # every run of the workflow, whatever its status (no status filter is served: one snapshot)
      jq -c --arg w "$wf:" '[to_entries[] | select(.key | startswith($w)) | .key as $k | range(.value) | {id:"\($k)#\(.)", status:($k | sub("^[^:]*:"; ""))}]' "$FIX/runs.json" > "$FIX/runs.all"
      jq -c --argjson p "$(pg=$(q page); echo "${pg:-1}")" --argjson n "$(q per_page)" '{workflow_runs: .[($p-1)*$n : $p*$n]}' "$FIX/runs.all" > "$FIX/runs.page"
      reply 200 "$(cat "$FIX/runs.page")" ;;
    /repos/AgentRadarLabs/opencodex/actions/runners\?*)
      need "$STUB_GHA"
      reply 200 "$(page_of "$FIX/runners.json" "$(q page)" "$(q per_page)" runners)" ;;
    /repos/AgentRadarLabs/opencodex/actions/runners/registration-token)
      need "$STUB_GHA"; [ "$M" = POST ] || reply 405 '{}'
      reply 201 "{\"token\":\"$STUB_REG\",\"expires_at\":\"2099-01-01T00:00:00Z\"}" ;;
    /repos/AgentRadarLabs/opencodex/actions/runners/*)
      need "$STUB_GHA"; [ "$M" = DELETE ] || reply 405 '{}'
      id=${path##*/}
      if jq -e --argjson id "$id" 'any(.[]; .id == $id and .busy == true)' "$FIX/runners.json" >/dev/null; then reply 422 '{"message":"busy"}'; fi
      jq --argjson id "$id" 'map(select(.id != $id))' "$FIX/runners.json" > "$FIX/runners.tmp" && mv "$FIX/runners.tmp" "$FIX/runners.json"
      reply 204 '' ;;
  esac
fi
echo "stub curl: no route for $M $url" >&2; reply 404 '{"message":"no route"}'
EOF
chmod +x "$BIN/curl"

# ---- harness ----
FAILS=0 CASES=0
fail() { echo "FAIL [$CASE]: $*" >&2; FAILS=$((FAILS + 1)); }
ts() { date -u -d "@$((NOW - $1))" +%Y-%m-%dT%H:%M:%S+00:00; }
new_case() {
  CASE=$1; CASES=$((CASES + 1))
  FIX=$WORK/case.$CASES; mkdir -p "$FIX"; export FIX
  echo '[]' > "$FIX/servers.json"; echo '[]' > "$FIX/runners.json"; echo '{}' > "$FIX/runs.json"
  echo '[{"id":77,"name":"agentradar-ci-fork-burst"},{"id":78,"name":"other-firewall"}]' > "$FIX/firewalls.json"
  echo 1000 > "$FIX/next_id"; : > "$FIX/calls.log"; : > "$FIX/race_extra"; rm -f "$FIX/fail" "$FIX/wf404"
  SID=0; RID=0
}
add_server() { # name age_seconds [box=1]
  SID=$((SID + 1))
  jq --argjson id "$((100 + SID))" --arg n "$1" --arg c "$(ts "$2")" --argjson box "${3:-1}" \
    '. + [{id:$id, name:$n, created:$c, labels:(if $box == 1 then {"fork-ci-box":"1"} else {} end)}]' "$FIX/servers.json" > "$FIX/s.tmp" && mv "$FIX/s.tmp" "$FIX/servers.json"
}
add_runner() { # name status [busy]
  RID=$((RID + 1))
  jq --argjson id "$((500 + RID))" --arg n "$1" --arg s "$2" --argjson b "${3:-false}" \
    '. + [{id:$id, name:$n, status:$s, busy:$b}]' "$FIX/runners.json" > "$FIX/r.tmp" && mv "$FIX/r.tmp" "$FIX/runners.json"
}
set_runs() { jq --arg k "$1:$2" --argjson n "$3" '.[$k] = $n' "$FIX/runs.json" > "$FIX/runs.tmp" && mv "$FIX/runs.tmp" "$FIX/runs.json"; }
run() { # [VAR=val ...]: runs the script, RC and $FIX/out.txt
  set +e
  env PATH="$BIN:$PATH" FIX="$FIX" STUB_HC=$T_HC STUB_GH=$T_GH STUB_GHA=$T_GHA STUB_REG=$T_REG BURST_NOW=$NOW \
    HCLOUD_TOKEN=$T_HC GH_TOKEN=$T_GH GH_ADMIN_TOKEN=$T_GHA \
    HCLOUD_API=http://hcloud.test/v1 GH_API=http://gh.test CLOUD_INIT_TPL="$TPL" CI_RUNNER_MODE=own "$@" bash "${SCRIPT_UNDER_TEST:-$SCRIPT}" > "$FIX/out.txt" 2>&1
  RC=$?
  set -e
}
n_calls() { grep -cE "$1" "$FIX/calls.log" || true; }
eq() { [ "$1" = "$2" ] || fail "$3: expected '$2', got '$1'"; }
rc_is() { eq "$RC" "$1" "exit code (output: $(tr '\n' '|' < "$FIX/out.txt" | cut -c1-300))"; }
summary_is() { grep -qxF "burst-boxes $1" "$FIX/out.txt" || fail "summary: expected '$1', got '$(grep '^burst-boxes active' "$FIX/out.txt" || echo none)'"; }
out_has() { grep -qF -- "$1" "$FIX/out.txt" || fail "output lacks '$1'"; }

# 1. no active runs: every box and every fork-ci-box runner goes; others stay
new_case "active=0 deletes all"
add_server fork-ci-box-1-1 600; add_server fork-ci-box-1-2 600; add_server unrelated 99999 0
add_runner fork-ci-box-1-1 online; add_runner fork-ci-box-1-2 online; add_runner fork-ci-box-gone offline; add_runner mars-1 online
run
rc_is 0; summary_is "active=0 boxes=2->0 created=0 deleted=2"
eq "$(n_calls '^DELETE /servers/')" 2 "server deletes"
eq "$(n_calls '^DELETE /repos/.*/runners/')" 3 "runner deletes"
eq "$(jq -r 'map(.name)|join(",")' "$FIX/runners.json")" "mars-1" "runners left"
eq "$(jq -r 'map(.name)|join(",")' "$FIX/servers.json")" "unrelated" "servers left"
eq "$(n_calls '^POST /servers')" 0 "creates"

# 2. active across both workflows and statuses, no boxes: creates 2, checks the request and the cloud-init
new_case "active=3 boxes=0 creates 2"
set_runs ci.yml queued 2; set_runs fork-release.yml in_progress 1; set_runs ci.yml completed 9
run
rc_is 0; summary_is "active=3 boxes=0->2 created=2 deleted=0"
eq "$(n_calls '^POST /servers$')" 2 "creates"
eq "$(n_calls '^POST /repos/.*/registration-token$')" 1 "registration token calls"
eq "$(n_calls '^DELETE')" 0 "deletes"
P=$(ls "$FIX"/post.*.json | head -1)
eq "$(jq -r '[.server_type,.location,.image,.labels["fork-ci-box"],.firewalls[0].firewall,.start_after_create]|join(",")' "$P")" "cax21,hel1,ubuntu-24.04,1,77,true" "create body"
jq -r '.name' "$FIX"/post.*.json | grep -qE '^fork-ci-box-1800000000-[12]$' || fail "server names"
eq "$(jq -r '.name' "$FIX"/post.*.json | sort -u | wc -l)" 2 "unique names"
jq -r '.user_data' "$P" > "$FIX/ud.txt"
N=$(jq -r .name "$P")
grep -qF "REG_TOKEN=$T_REG" "$FIX/ud.txt" || fail "user_data lacks the registration token"
grep -qF "BOX_NAME=$N" "$FIX/ud.txt" || fail "user_data lacks the server name"
grep -qF "RUNNER_VERSION=2.337.0" "$FIX/ud.txt" || fail "runner version"
grep -qE '^ +RUNNER_SHA256=[0-9a-f]{64}$' "$FIX/ud.txt" || fail "runner sha256"
if grep -qE '@[A-Z_]+@' "$FIX/ud.txt"; then fail "unfilled placeholder in user_data"; fi
# cloud-init hardening (qa-sec rules of the paperclip boxes)
ln() { grep -nF -- "$1" "$FIX/ud.txt" | head -1 | cut -d: -f1; }
IPT=$(ln "iptables -A OUTPUT -d 169.254.169.254 -m owner --uid-owner runner -j REJECT")
[ -n "$IPT" ] || fail "no metadata block rule for the job user"
BLOCKSTART=$(ln "systemctl start burst-metadata-block.service"); CFG=$(ln "./config.sh --unattended"); UNS=$(ln "unset REG_TOKEN"); ENA=$(ln "systemctl enable --now burst-runner.service")
for v in "$BLOCKSTART" "$CFG" "$UNS" "$ENA"; do [ -n "$v" ] || fail "a hardening step is missing from the cloud-init"; done
[ "$BLOCKSTART" -lt "$CFG" ] && [ "$CFG" -lt "$UNS" ] && [ "$UNS" -lt "$ENA" ] || fail "order: metadata block < config < token unset < runner start"
grep -q "Requires=burst-metadata-block.service" "$FIX/ud.txt" || fail "runner unit does not require the metadata block"
grep -qE '^ +User=runner$' "$FIX/ud.txt" || fail "runner service is not User=runner"
grep -q "shred -u /root/.burst-box.env" "$FIX/ud.txt" || fail "token env file is not shredded"
grep -q "user-data.txt" "$FIX/ud.txt" || fail "cloud-init user-data copies are not shredded"
grep -q "sha256sum -c" "$FIX/ud.txt" || fail "no sha256 check of the runner"
grep -q "ACTIONS_RUNNER_INPUT_TOKEN=" "$FIX/ud.txt" || fail "token must go in by environment"
if grep -qE -- '--token|--ephemeral|set -x|docker|(^|[^a-z])sudo|NOPASSWD|-G ' "$FIX/ud.txt"; then fail "forbidden word in the cloud-init (--token, --ephemeral, set -x, docker, sudo)"; fi
grep -qE -- '--replace' "$FIX/ud.txt" || fail "no --replace"
grep -q -- "--labels \"\$4\"" "$FIX/ud.txt" && grep -q "RUNNER_LABELS=hz-burst,hz-ephemeral" "$FIX/ud.txt" || fail "runner labels"
if python3 -c 'import yaml' 2>/dev/null; then
  python3 -I - "$FIX/ud.txt" "$FIX/setup.sh" <<'PY' || fail "cloud-init YAML"
import sys, yaml
d = yaml.safe_load(open(sys.argv[1]))
files = {f['path']: f for f in d['write_files']}
assert files['/root/.burst-box.env']['permissions'] == '0600'
assert files['/usr/local/sbin/burst-box-setup.sh']['permissions'] == '0700'
assert d['runcmd'] == [['/usr/local/sbin/burst-box-setup.sh']]
assert [u['name'] for u in d['users']] == ['runner'] and 'sudo' not in d['users'][0]
open(sys.argv[2], 'w').write(files['/usr/local/sbin/burst-box-setup.sh']['content'])
PY
  bash -n "$FIX/setup.sh" || fail "embedded setup script syntax"
else
  echo "burst-boxes.check: python3 yaml missing, cloud-init YAML parse skipped" >&2
fi

# 3. two boxes already: no create
new_case "boxes=2 creates 0"
add_server fork-ci-box-1-1 600; add_server fork-ci-box-1-2 600; add_runner fork-ci-box-1-1 online; add_runner fork-ci-box-1-2 online
set_runs ci.yml in_progress 1
run
rc_is 0; summary_is "active=1 boxes=2->2 created=0 deleted=0"
eq "$(n_calls '^(POST|DELETE)')" 0 "writes"

# 4. one box: one more
new_case "boxes=1 creates 1"
add_server fork-ci-box-1-1 600; set_runs fork-release.yml waiting 1
run
rc_is 0; summary_is "active=1 boxes=1->2 created=1 deleted=0"
eq "$(n_calls '^POST /servers$')" 1 "creates"

# 5. race: a third box lands after the create: the newest goes
new_case "race trims to 2"
set_runs ci.yml requested 1; echo 1 > "$FIX/race_extra"
run
rc_is 0; summary_is "active=1 boxes=0->2 created=2 deleted=1"
eq "$(n_calls '^DELETE /servers/')" 1 "server deletes"
grep -qx "DELETE /servers/$(cat "$FIX/extra_id")" "$FIX/calls.log" || fail "the newest box was not the one deleted"

# 5b. already above the cap with no create: trimmed too
new_case "3 boxes trims to 2"
add_server fork-ci-box-1-1 900; add_server fork-ci-box-1-2 800; add_server fork-ci-box-1-3 100; set_runs ci.yml queued 1
run
rc_is 0; summary_is "active=1 boxes=3->2 created=0 deleted=1"
eq "$(jq -r 'map(.name)|join(",")' "$FIX/servers.json")" "fork-ci-box-1-1,fork-ci-box-1-2" "servers left"

# 6. wrong-project guard
new_case "wrong project guard"
add_server fork-ci-box-1-1 600; add_server agentradar-ci-controller 99999 0; set_runs ci.yml queued 1
run
rc_is 1; out_has "agentradar-ci-controller"; out_has "wrong project"
eq "$(n_calls '^(POST|DELETE)')" 0 "writes"

# 7. leak guard: older than 6 h goes whatever the load, its runner too, and it is replaced
new_case "leak > 6h deleted"
add_server fork-ci-box-old 25000; add_server fork-ci-box-young 600; add_server fork-ci-box-edge 21500
add_runner fork-ci-box-old online; add_runner fork-ci-box-young online; add_runner fork-ci-box-edge online
set_runs ci.yml in_progress 1
run
rc_is 0; summary_is "active=1 boxes=3->2 created=0 deleted=1"
eq "$(jq -r 'map(.name)|sort|join(",")' "$FIX/runners.json")" "fork-ci-box-edge,fork-ci-box-young" "runners left (old one removed)"
if jq -e 'any(.[]; .name == "fork-ci-box-old")' "$FIX/servers.json" >/dev/null; then fail "old box still there"; fi
new_case "leak with load is replaced"
add_server fork-ci-box-old 25000; add_server fork-ci-box-young 600; set_runs ci.yml in_progress 1
run
rc_is 0; summary_is "active=1 boxes=2->2 created=1 deleted=1"
new_case "leak with no load"
add_server fork-ci-box-old 30000
run
rc_is 0; summary_is "active=0 boxes=1->0 created=0 deleted=1"

# 8. offline orphan runners go; runners of live boxes and foreign runners stay
new_case "orphan runner removed"
add_server fork-ci-box-1-1 600; add_server fork-ci-box-1-2 600; set_runs ci.yml queued 1
add_runner fork-ci-box-1-1 online; add_runner fork-ci-box-1-2 offline; add_runner fork-ci-box-dead offline
add_runner fork-ci-box-busy-dead online; add_runner team-runner offline
run
rc_is 0; summary_is "active=1 boxes=2->2 created=0 deleted=0"
eq "$(jq -r 'map(.name)|sort|join(",")' "$FIX/runners.json")" "fork-ci-box-1-1,fork-ci-box-1-2,fork-ci-box-busy-dead,team-runner" "runners left"
eq "$(n_calls '^DELETE /repos/.*/runners/')" 1 "runner deletes"

# 8b. a busy runner (422) is left, not a failure
new_case "busy runner tolerated"
add_runner fork-ci-box-x online true
run
rc_is 0; out_has "busy"

# 9. empty sha256 pin: creating is refused, nothing is written
new_case "empty RUNNER_SHA256 refuses creates"
sed 's/^RUNNER_SHA256=.*/RUNNER_SHA256=/' "$SCRIPT" > "$WORK/burst-boxes.nosha.sh"
set_runs ci.yml queued 1
SCRIPT_UNDER_TEST=$WORK/burst-boxes.nosha.sh run
rc_is 1; out_has "RUNNER_SHA256"
eq "$(n_calls '^(POST|DELETE)')" 0 "writes"
new_case "empty RUNNER_SHA256 still deletes"
add_server fork-ci-box-1-1 600
SCRIPT_UNDER_TEST=$WORK/burst-boxes.nosha.sh run
rc_is 0; summary_is "active=0 boxes=1->0 created=0 deleted=1"

# 10. firewall missing
new_case "firewall missing"
echo '[{"id":78,"name":"other-firewall"}]' > "$FIX/firewalls.json"; set_runs ci.yml queued 1
run
rc_is 1; out_has "agentradar-ci-fork-burst"
eq "$(n_calls '^POST /servers')" 0 "creates"

# 11. pagination (1 per page) on servers, runs and runners
new_case "pagination"
add_server fork-ci-box-1-1 600; add_server fork-ci-box-1-2 600; add_server plain 600 0
set_runs ci.yml queued 2; set_runs fork-release.yml queued 1
add_runner fork-ci-box-1-1 online; add_runner fork-ci-box-1-2 online; add_runner fork-ci-box-orphan offline
run PER_PAGE=1
rc_is 0; summary_is "active=3 boxes=2->2 created=0 deleted=0"
eq "$(n_calls '^GET /servers')" 3 "server pages"
eq "$(n_calls '^GET /repos/.*/runners\?')" 4 "runner pages (3 full pages, then an empty one)"
eq "$(n_calls '^DELETE /repos/.*/runners/')" 1 "runner deletes"

# 12. API errors fail the run
new_case "list error fails"
echo '^GET /servers' > "$FIX/fail"
run
rc_is 1; out_has "HTTP 500"
new_case "delete error fails"
add_server fork-ci-box-1-1 600; echo '^DELETE /servers' > "$FIX/fail"
run
rc_is 1; out_has "HTTP 500"
new_case "create error fails"
set_runs ci.yml queued 1; echo '^POST /servers' > "$FIX/fail"
run
rc_is 1; out_has "HTTP 500"

# 13. missing or odd tokens
new_case "missing token"
run GH_ADMIN_TOKEN=
rc_is 1; out_has "GH_ADMIN_TOKEN is not set"
eq "$(n_calls '.')" 0 "calls"

# 15. runs are one snapshot per workflow (no status filter), completed ones do not count
new_case "single snapshot count"
set_runs ci.yml queued 1; set_runs ci.yml in_progress 1; set_runs ci.yml requested 1; set_runs ci.yml waiting 1; set_runs ci.yml pending 1; set_runs ci.yml completed 5
set_runs fork-release.yml completed 3
run
rc_is 0; summary_is "active=5 boxes=0->2 created=2 deleted=0"
eq "$(n_calls '^GET /repos/.*/workflows/.*/runs\?')" 2 "run list calls (one per workflow)"
eq "$(n_calls 'runs\?.*status=')" 0 "status-filtered calls"

# 16. a workflow file the repo does not have counts 0; other errors die
new_case "404 workflow counts 0"
echo fork-release.yml > "$FIX/wf404"; set_runs ci.yml queued 1
run
rc_is 0; summary_is "active=1 boxes=0->2 created=2 deleted=0"; out_has "workflow fork-release.yml not found, counted 0"
new_case "both workflows 404"
printf 'ci.yml\nfork-release.yml\n' > "$FIX/wf404"; add_server fork-ci-box-1-1 600; add_runner fork-ci-box-1-1 online
run
rc_is 0; summary_is "active=0 boxes=1->0 created=0 deleted=1"
new_case "runs list error dies"
echo '^GET /repos/.*/workflows/fork-release.yml/runs' > "$FIX/fail"; set_runs ci.yml queued 1
run
rc_is 1; out_has "HTTP 500"
eq "$(n_calls '^POST /servers')" 0 "creates"

# 17. the leak and failed-setup guards run even when counting fails
new_case "guards run when the count fails"
add_server fork-ci-box-old 25000; add_server fork-ci-box-nevers 1500; add_server fork-ci-box-ok 600
add_runner fork-ci-box-old online; add_runner fork-ci-box-ok online
echo '^GET /repos/.*/workflows/ci.yml/runs' > "$FIX/fail"
run
rc_is 1; out_has "HTTP 500"
eq "$(n_calls '^DELETE /servers/')" 2 "server deletes before the failure"
eq "$(jq -r 'map(.name)|join(",")' "$FIX/servers.json")" "fork-ci-box-ok" "servers left"

# 18. old box with a busy runner is kept up to 12 h, then deleted
new_case "busy old box kept"
add_server fork-ci-box-busy 25000; add_server fork-ci-box-idle 600
add_runner fork-ci-box-busy online true; add_runner fork-ci-box-idle online; set_runs ci.yml in_progress 1
run
rc_is 0; summary_is "active=1 boxes=2->2 created=0 deleted=0"; out_has "fork-ci-box-busy older than 6 h but its runner is busy, kept"
new_case "busy box past 12 h deleted"
add_server fork-ci-box-busy 44000; add_server fork-ci-box-idle 600
add_runner fork-ci-box-busy online true; add_runner fork-ci-box-idle online; set_runs ci.yml in_progress 1
run
rc_is 0; summary_is "active=1 boxes=2->2 created=1 deleted=1"; out_has "fork-ci-box-busy older than 12 h, deleted"

# 19. CI_RUNNER_MODE not own: everything is deleted, nothing created, runs are not even counted
new_case "mode off deletes all"
add_server fork-ci-box-1-1 600; add_server fork-ci-box-1-2 600
add_runner fork-ci-box-1-1 online; add_runner fork-ci-box-1-2 online; add_runner team-runner online; set_runs ci.yml in_progress 2
run CI_RUNNER_MODE=off
rc_is 0; summary_is "active=0 boxes=2->0 created=0 deleted=2"
eq "$(n_calls '^POST /servers')" 0 "creates"
eq "$(n_calls '^DELETE /repos/.*/runners/')" 2 "runner deletes"
eq "$(jq -r 'map(.name)|join(",")' "$FIX/runners.json")" "team-runner" "runners left"
new_case "mode unset deletes all"
add_server fork-ci-box-1-1 600; set_runs ci.yml in_progress 2
run CI_RUNNER_MODE=
rc_is 0; summary_is "active=0 boxes=1->0 created=0 deleted=1"

# 20. failed setup: a box past 20 min with no runner of its name is deleted and replaced; younger or registered ones stay
new_case "unregistered box deleted"
add_server fork-ci-box-dead 1500; add_server fork-ci-box-new 600; set_runs ci.yml queued 1
run
rc_is 0; summary_is "active=1 boxes=2->2 created=1 deleted=1"; out_has "box fork-ci-box-dead never registered"
if jq -e 'any(.[]; .name == "fork-ci-box-dead")' "$FIX/servers.json" >/dev/null; then fail "dead box still there"; fi
new_case "registered box (even offline) stays"
add_server fork-ci-box-a 1500; add_server fork-ci-box-b 1500; add_runner fork-ci-box-a online; add_runner fork-ci-box-b offline; set_runs ci.yml queued 1
run
rc_is 0; summary_is "active=1 boxes=2->2 created=0 deleted=0"

# 14. the tokens appear in no output and in no curl argument
for d in "$WORK"/case.*; do
  for t in $T_HC $T_GH $T_GHA $T_REG; do
    if grep -qF "$t" "$d/out.txt" "$d/argv.log" 2>/dev/null; then echo "FAIL [tokens]: a token value shows in $d" >&2; FAILS=$((FAILS + 1)); fi
  done
done

if [ "$FAILS" -ne 0 ]; then echo "burst-boxes.check FAILED ($FAILS)" >&2; exit 1; fi
echo "burst-boxes.check OK"
