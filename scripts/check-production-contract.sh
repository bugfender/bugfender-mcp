#!/usr/bin/env bash
# Read-only: resolve the production rollout, not the current backend branch tip.
set -euo pipefail
repo=bugfender/ovh-lab
runs="repos/$repo/actions/workflows/deploy-ovh-prod-web-ui.yml/runs?per_page=1"
latest() {
  gh api "$runs" --jq '.workflow_runs[0] | [.id,.run_attempt,.event,.head_branch,.status,.conclusion,.head_sha] | @tsv'
}
record=$(latest)
IFS=$'\t' read -r run attempt event branch status conclusion deploy_sha <<< "$record"
if [[ $event != push || $branch != main || $status != completed || $conclusion != success || ! $deploy_sha =~ ^[0-9a-f]{40}$ ]]; then
  echo 'Cannot establish production revision from latest rollout. Expected a completed successful main push (manual overrides are not inferred).' >&2
  exit 1
fi
tag=$(gh api -H 'Accept: application/vnd.github.raw+json' "repos/$repo/contents/helm/prod/ci/.env.ui?ref=$deploy_sha" | awk -F= '/^REVISION=/{print $2}')
[[ $tag =~ ^r[0-9a-f]{7}$ ]] || { echo 'Unexpected production revision format' >&2; exit 1; }
short=${tag#r}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GIT_TERMINAL_PROMPT=0
url=git@bitbucket.org:bugfender/remote-logger-web.git
export GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=yes'
if [[ -n ${BF_BITBUCKET_READ_TOKEN:-} ]]; then
  url=https://bitbucket.org/bugfender/remote-logger-web.git
  # Repository access token: never embed the credential in the URL or git config.
  export GIT_ASKPASS="$tmp/askpass"
  printf '%s\n' '#!/bin/sh' 'case "$1" in Username*) echo x-token-auth;; Password*) printf "%s\n" "$BF_BITBUCKET_READ_TOKEN";; *) exit 1;; esac' > "$GIT_ASKPASS"
  chmod 700 "$GIT_ASKPASS"
fi
git_db="$tmp/source.git"
git init --quiet --bare "$git_db"
git --git-dir="$git_db" remote add origin "$url"
source_git() { git --git-dir="$git_db" -c credential.helper= "$@"; }
# Usually the deployed commit is still the tip. If main-ui moved, fetch its history
# without checking out the repository or using the newer contract by mistake.
source_git fetch --quiet --filter=blob:none --depth=1 origin refs/heads/main-ui
tip=$(source_git rev-parse FETCH_HEAD)
if [[ $tip != "$short"* ]]; then
  source_git fetch --quiet --filter=blob:none --unshallow origin refs/heads/main-ui
fi
commit=$(source_git rev-parse --verify "$short^{commit}")
source_git merge-base --is-ancestor "$commit" FETCH_HEAD
checker_args=()
for file in types.gen.ts openapi.json; do
  path=bugfender-web/mcp-contract/$file
  if ! blob=$(source_git rev-parse --verify "$commit:$path" 2>/dev/null); then
    echo "Deployment $tag does not contain $path; release the backend contract before publishing this MCP." >&2
    exit 1
  fi
  source_git cat-file blob "$blob" > "$tmp/$file"
  [[ $(source_git hash-object "$tmp/$file") == "$blob" ]] || { echo 'Backend Git blob integrity check failed' >&2; exit 1; }
  digest=$(node -e 'const fs=require("node:fs"),c=require("node:crypto");console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$tmp/$file")
  checker_args+=("$tmp/$file" "$digest")
done
node "$(dirname "$0")/check-contract.mjs" "${checker_args[@]}"
[[ $(latest) == "$record" ]] || { echo 'Production rollout changed during check; retry.' >&2; exit 1; }
printf 'Verified rollout https://github.com/%s/actions/runs/%s (attempt %s), backend %s\n' "$repo" "$run" "$attempt" "$commit"
