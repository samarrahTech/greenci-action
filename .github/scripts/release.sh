#!/usr/bin/env bash
# Steps of .github/workflows/release.yml. Each subcommand is one job, so a
# failing check stops the release before anything customers use changes.
#
#   release.sh preflight   checks the commit, version, changelog and approval gate
#   release.sh canary      re-runs the standing canary PR 5 times on that commit
#   release.sh publish     tags vX.Y.Z, moves the major tag, publishes the Release
#   release.sh verify      runs a bootstrap pinned to the major tag and checks it
#   release.sh rollback    moves the major tag back and restores the old latest
#
# Inputs come from the environment: VERSION (X.Y.Z), SHA, REPO, and for the
# canary repository CANARY_REPO with a GH_TOKEN that can re-run its workflows,
# dispatch its bootstrap and close its pull requests.
set -euo pipefail

CANARY_REPO=${CANARY_REPO:-samarrahTech/greenci-landing}
CANARY_PR=${CANARY_PR:-42}
CANARY_WORKFLOW=${CANARY_WORKFLOW:-dogfood.yml}
BOOTSTRAP_WORKFLOW=${BOOTSTRAP_WORKFLOW:-greenci-bootstrap.yml}
CANARY_RUNS=${CANARY_RUNS:-5}
# A canary or bootstrap run takes 2 to 4 minutes; anything near this is stuck.
RUN_TIMEOUT=${RUN_TIMEOUT:-1800}

# stderr, so a failure inside $(...) still reaches the log.
fail() { echo "::error::$1" >&2; exit 1; }
summary() { echo "$1" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"; }
output() { echo "$1=$2" >> "${GITHUB_OUTPUT:-/dev/null}"; }
major_tag() { echo "v${VERSION%%.*}"; }

# Prints a run's log without the job and step columns gh puts in front.
run_log() { gh run view "$1" -R "$CANARY_REPO" --attempt "$2" --log | sed -E 's/^[^\t]*\t[^\t]*\t//'; }

# Waits until attempt $2 of run $1 has finished and prints its conclusion.
wait_for() {
  local id=$1 attempt=$2 waited=0 state
  while :; do
    state=$(gh run view "$id" -R "$CANARY_REPO" --json attempt,status,conclusion \
      --jq '"\(.attempt) \(.status) \(.conclusion)"')
    # shellcheck disable=SC2086 # split into attempt, status, conclusion
    set -- $state
    if [ "$1" = "$attempt" ] && [ "$2" = completed ]; then
      echo "$3"
      return
    fi
    [ "$waited" -ge "$RUN_TIMEOUT" ] && fail "run $id attempt $attempt did not finish in ${RUN_TIMEOUT}s"
    sleep 30
    waited=$((waited + 30))
  done
}

preflight() {
  [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "version must look like 1.6.1, got '$VERSION'"
  tag_missing "v$VERSION" || fail "tag v$VERSION already exists"
  # publish moves the major tag; a new major needs its first tag made by hand.
  ! tag_missing "$(major_tag)" || fail "tag $(major_tag) does not exist yet; create it for a new major by hand"

  # The job's checkout is $SHA, so read the release files from it.
  local pkg
  pkg=$(jq -r .version package.json)
  [ "$pkg" = "$VERSION" ] || fail "package.json at $SHA is $pkg, not $VERSION. Merge the release PR first."
  [ -f CHANGELOG.md ] || fail "CHANGELOG.md is missing at $SHA"
  notes > /dev/null

  # The release PR has usually just merged: give CI on main time to finish.
  local ci waited=0
  while :; do
    ci=$(gh api "repos/$REPO/actions/runs?head_sha=$SHA&event=push" \
      --jq '[.workflow_runs[] | select(.name == "CI")][0] | "\(.status // "none") \(.conclusion // "")"')
    case "$ci" in
      "completed success") break ;;
      completed*) fail "CI on $SHA finished '${ci#completed }', not success" ;;
      none*) fail "no CI run found for $SHA" ;;
    esac
    [ "$waited" -ge 1200 ] && fail "CI on $SHA is still '$ci' after 20 minutes"
    sleep 30
    waited=$((waited + 30))
  done

  # A job that names an environment which does not exist creates it without
  # protection, so the approval step would silently disappear.
  local reviewers
  reviewers=$(gh api "repos/$REPO/environments/release" \
    --jq '[.protection_rules[]? | select(.type == "required_reviewers")] | length' 2>/dev/null) || reviewers=0
  [ "$reviewers" -gt 0 ] 2>/dev/null || fail "environment 'release' is missing or has no required reviewers"

  summary "Releasing v$VERSION from $SHA; $(major_tag) moves after approval."
}

# Succeeds when tag $1 does not exist; any error other than 404 stops the run.
tag_missing() {
  local err
  if err=$(gh api "repos/$REPO/git/ref/tags/$1" 2>&1 >/dev/null); then
    return 1
  fi
  case "$err" in
    *"HTTP 404"*) return 0 ;;
    *) fail "could not look up tag $1: $err" ;;
  esac
}

# Prints the CHANGELOG.md section for $VERSION, without its heading.
notes() {
  local body
  body=$(awk -v h="## v$VERSION" '
    $0 == h { on = 1; next }
    on && /^## / { exit }
    on { print }
  ' CHANGELOG.md)
  [ -n "$(echo "$body" | tr -d '[:space:]')" ] || fail "CHANGELOG.md has no '## v$VERSION' section"
  echo "$body"
}

# Prints the id of the newest canary run on the canary PR's branch.
latest_canary() {
  gh run list -R "$CANARY_REPO" --workflow "$CANARY_WORKFLOW" -L 1 --branch "$1" \
    --json databaseId --jq '.[0].databaseId // empty'
}

canary() {
  local branch id attempt conclusion log ran created old runs=""
  branch=$(gh pr view "$CANARY_PR" -R "$CANARY_REPO" --json headRefName --jq .headRefName)
  id=$(latest_canary "$branch")
  [ -n "$id" ] || fail "no $CANARY_WORKFLOW run found for $CANARY_REPO PR #$CANARY_PR"

  for n in $(seq 1 "$CANARY_RUNS"); do
    attempt=$(gh run view "$id" -R "$CANARY_REPO" --json attempt --jq .attempt)
    # A run still going cannot be re-run; let it finish first.
    wait_for "$id" "$attempt" >/dev/null
    created=$(gh run view "$id" -R "$CANARY_REPO" --json createdAt --jq '.createdAt | fromdate')
    if [ $(($(date +%s) - created)) -gt $((29 * 86400)) ]; then
      # GitHub re-runs a run for 30 days only. Reopening the PR starts a new one.
      old=$id
      gh pr close "$CANARY_PR" -R "$CANARY_REPO" >/dev/null
      gh pr reopen "$CANARY_PR" -R "$CANARY_REPO" >/dev/null
      for _ in $(seq 1 20); do
        sleep 15
        id=$(latest_canary "$branch")
        [ -n "$id" ] && [ "$id" != "$old" ] && break
      done
      [ -n "$id" ] && [ "$id" != "$old" ] || fail "reopening PR #$CANARY_PR started no new canary run within 5 minutes"
      attempt=1
    else
      gh run rerun "$id" -R "$CANARY_REPO"
      attempt=$((attempt + 1))
      sleep 15
    fi
    conclusion=$(wait_for "$id" "$attempt")
    log=$(run_log "$id" "$attempt")
    ran=$(echo "$log" | grep -A6 'checkout --progress --force -B main' | grep -oE '[0-9a-f]{40}' | head -1 || true)

    [ "$ran" = "$SHA" ] || fail "canary run $n ($id attempt $attempt) used greenci-action ${ran:-unknown}, not $SHA. Did main move?"
    echo "$log" | grep -q 'GreenCI complete:' || fail "canary run $n ($id attempt $attempt) did not run GreenCI"
    # The app or a generated test being wrong does not count against the
    # release, but telling those apart needs a person: any failure stops here.
    [ "$conclusion" = success ] || fail "canary run $n ($id attempt $attempt) finished '$conclusion'"

    echo "canary $n/$CANARY_RUNS: $id attempt $attempt, $(echo "$log" | grep -oE 'GreenCI complete: [^\r]*' | head -1)"
    runs="$runs $id/$attempt"
  done
  summary "Canary: $CANARY_RUNS runs on $SHA passed:$runs"
}

publish() {
  local major old previous
  major=$(major_tag)
  old=$(gh api "repos/$REPO/git/ref/tags/$major" --jq .object.sha)
  previous=$(gh release view -R "$REPO" --json tagName --jq .tagName)
  output old_sha "$old"
  output previous_release "$previous"
  summary "Rollback: $major was at $old; latest release was $previous."

  gh api "repos/$REPO/git/refs" -f ref="refs/tags/v$VERSION" -f sha="$SHA" >/dev/null
  gh api -X PATCH "repos/$REPO/git/refs/tags/$major" -f sha="$SHA" -F force=true >/dev/null
  notes > notes.md
  gh release create "v$VERSION" -R "$REPO" --title "v$VERSION" --notes-file notes.md --latest --verify-tag
  summary "Tagged v$VERSION and moved $major to $SHA."
}

verify() {
  local major url id conclusion log pr
  major=$(major_tag)
  local started out
  # A minute early, so a runner clock ahead of GitHub's still finds the run.
  started=$(date -u -d '-1 minute' +%Y-%m-%dT%H:%M:%SZ)
  out=$(gh workflow run "$BOOTSTRAP_WORKFLOW" -R "$CANARY_REPO" 2>&1) \
    || fail "could not start $BOOTSTRAP_WORKFLOW in $CANARY_REPO: $out"
  url=$(echo "$out" | grep -oE 'https://[^ ]+/actions/runs/[0-9]+' || true)
  id=${url##*/}
  sleep 15
  # Older gh does not print the new run's URL; find it by start time instead.
  if [ -z "$id" ]; then
    id=$(gh run list -R "$CANARY_REPO" --workflow "$BOOTSTRAP_WORKFLOW" -L 5 --event workflow_dispatch \
      --json databaseId,createdAt --jq "[.[] | select(.createdAt >= \"$started\")] | first | .databaseId // empty")
  fi
  [ -n "$id" ] || fail "started $BOOTSTRAP_WORKFLOW in $CANARY_REPO but could not find its run"
  conclusion=$(wait_for "$id" 1)
  log=$(run_log "$id" 1)

  pr=$(echo "$log" | grep -oE 'Opened bootstrap PR #[0-9]+' | grep -oE '[0-9]+$' | head -1 || true)
  if [ -n "$pr" ]; then
    gh pr close "$pr" -R "$CANARY_REPO" --delete-branch \
      --comment "Post-release check for greenci-action v$VERSION ($major = ${SHA:0:7}). Closing; not meant to merge." >/dev/null
  fi

  echo "$log" | grep -q "greenci-action@$major' (SHA:$SHA)" \
    || fail "bootstrap run $id did not use greenci-action@$major at $SHA"
  [ "$conclusion" = success ] || fail "bootstrap run $id on @$major finished '$conclusion'"
  summary "Check after the move: $CANARY_REPO run $id on @$major: $(echo "$log" | grep -oE 'Bootstrap complete: [0-9]+/[0-9]+ tests passing' | head -1)."
}

rollback() {
  local major
  major=$(major_tag)
  [ -n "${OLD_SHA:-}" ] || fail "no recorded commit to move $major back to; move it by hand"
  gh api -X PATCH "repos/$REPO/git/refs/tags/$major" -f sha="$OLD_SHA" -F force=true >/dev/null
  if [ -n "${PREVIOUS_RELEASE:-}" ]; then
    gh release edit "$PREVIOUS_RELEASE" -R "$REPO" --latest >/dev/null
  fi
  summary "Rolled back: $major is at $OLD_SHA again and $PREVIOUS_RELEASE is latest. Tag v$VERSION and its Release are kept for the record."
  echo "::warning::$major moved back to $OLD_SHA"
}

case "${1:-}" in
  preflight | canary | publish | verify | rollback) "$1" ;;
  *) fail "usage: release.sh preflight|canary|publish|verify|rollback" ;;
esac
