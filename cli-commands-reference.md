# CLI Commands Reference

Useful command-line operations for the Jenkins-as-Code project.

## 1. GitHub CLI (`gh`)

Run these inside the repository: `gh` detects the repo from the `origin`
remote. In `gh api`, `{owner}` and `{repo}` are filled in automatically.

The branch model these commands follow:

```text
feature/<name> ──PR──▶ develop (0 approvals, Jenkins check) ──promotion PR──▶ main (1 approval from a 2nd account)
```

- New work: a `feature/<name>` branch cut from `develop`, merged into `develop` through a PR.
- `main` only receives `develop`, through a promotion PR. Never open a PR from a feature branch to `main`.
- Never use `--admin` to bypass a review or a failing check.

### 1.1 Setup and authentication

```bash
# Who am I logged in as, and with which scopes
gh auth status

# Log in (browser flow); repo, read:org and workflow scopes are enough here
gh auth login

# If the folder has several remotes, choose which repo gh uses
gh repo set-default JFKTBonny/jenkins-as-code
```

### 1.2 Repository

```bash
# Summary and README in the terminal; --web opens it in the browser
gh repo view
gh repo view --web

# Settings that matter for branch management
gh repo view --json nameWithOwner,defaultBranchRef,deleteBranchOnMerge,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed

# Delete the head branch automatically after a PR is merged
gh repo edit --delete-branch-on-merge

# Clone the repository
gh repo clone JFKTBonny/jenkins-as-code
```

### 1.3 Branches

`gh` has no `branch` command: use `git` for local branches and `gh api` for
remote ones.

```bash
# Start new work from the latest develop
git fetch origin
git switch -c feature/<name> origin/develop
git push -u origin feature/<name>

# Remote branches and whether they are protected
gh api 'repos/{owner}/{repo}/branches' --jq '.[] | "\(.name) protected=\(.protected)"'

# How far develop is ahead of / behind main (before a promotion PR)
gh api 'repos/{owner}/{repo}/compare/main...develop' --jq '"ahead=\(.ahead_by) behind=\(.behind_by)"'

# Commits in develop that are not in main yet
git log --oneline origin/main..origin/develop

# Remote branches already merged into develop (candidates for cleanup)
git fetch --prune origin
git branch -r --merged origin/develop | grep -vE 'origin/(develop|main|HEAD)'

# Delete a merged branch, remote then local (cannot be undone from here)
git push origin --delete feature/<name>
git branch -d feature/<name>

# The same remote delete through the API
gh api --method DELETE 'repos/{owner}/{repo}/git/refs/heads/feature/<name>'
```

### 1.4 Branch protection

`scripts/repo-branches-security.sh` manages the protection settings (backup
first, then apply). To read them:

```bash
# Summary of a branch's protection
gh api 'repos/{owner}/{repo}/branches/main/protection' --jq '{
  approvals:    .required_pull_request_reviews.required_approving_review_count,
  stale_dismiss: .required_pull_request_reviews.dismiss_stale_reviews,
  checks:       .required_status_checks.contexts,
  conversation: .required_conversation_resolution.enabled,
  enforce_admins: .enforce_admins.enabled
}'

# Full JSON, e.g. as a backup before changing anything
gh api 'repos/{owner}/{repo}/branches/develop/protection' > develop-protection.json

# Rulesets (the newer protection mechanism; this repo uses classic protection)
gh ruleset list

# Through the project script
scripts/repo-branches-security.sh --backup-only
```

Expected today: `main` needs 1 approval and the `continuous-integration/jenkins/pr-head`
check; `develop` needs 0 approvals and the same check. See `docs/security.md`.

### 1.5 Pull requests

```bash
# Open a PR from the current branch into develop (title/body from the commits)
gh pr create --base develop --fill
# ...or with an explicit title and a body file
gh pr create --base develop --title "feat: ..." --body-file pr.md

# Open it as a draft while pipelines are still running, then mark it ready
gh pr create --base develop --fill --draft
gh pr ready <number>

# PRs for the current branch, created by you, and asking for your review
gh pr status

# List PRs: open (default), merged, or all
gh pr list
gh pr list --state merged --limit 10
gh pr list --state all --limit 10
gh pr list --base main                 # everything targeting main

# Details, diff, and files
gh pr view <number>
gh pr view <number> --web
gh pr diff <number>
gh pr diff <number> --name-only

# Jenkins status checks; --watch refreshes until they finish
gh pr checks <number>
gh pr checks <number> --watch

# Check out someone's PR locally to test it
gh pr checkout <number>

# Review (the second account does this on promotion PRs)
gh pr review <number> --approve
gh pr review <number> --request-changes --body "reason"
gh pr comment <number> --body "text"

# Merge with a merge commit and delete the branch (only when checks are green)
gh pr merge <number> --merge --delete-branch

# Edit, close, or reopen
gh pr edit <number> --title "new title" --add-label documentation
gh pr close <number> --comment "superseded by #<n>"
gh pr reopen <number>
```

### 1.6 Promoting develop to main

```bash
# 1. Check what will be promoted
gh api 'repos/{owner}/{repo}/compare/main...develop' --jq '.ahead_by'
git log --oneline origin/main..origin/develop

# 2. Open the promotion PR
gh pr create --base main --head develop --title "promote: merge develop into main" --fill

# 3. The second account approves, then the PR is merged once checks pass
gh pr checks <number> --watch
gh pr merge <number> --merge
```

Do not pass `--delete-branch` here: `develop` must stay. While a `develop → main`
PR is open, Jenkins does not build `develop` on its own (multibranch
`strategyId(1)`, see `docs/roadmap.md`, phase 6).

### 1.7 Commit status checks and the Jenkins webhook

```bash
# Combined status and each Jenkins context for a commit
gh api "repos/{owner}/{repo}/commits/$(git rev-parse HEAD)/status" \
  --jq '.state, (.statuses[] | "\(.context) \(.state) \(.target_url)")'

# The webhook: URL, events, active
gh api 'repos/{owner}/{repo}/hooks' --jq '.[] | {id, url: .config.url, events, active}'

# Its last deliveries (HTTP status 200 = Jenkins received it)
gh api 'repos/{owner}/{repo}/hooks/<hook-id>/deliveries?per_page=5' \
  --jq '.[] | "\(.delivered_at) \(.event) \(.status_code)"'

# Redeliver a failed delivery
gh api --method POST 'repos/{owner}/{repo}/hooks/<hook-id>/deliveries/<delivery-id>/attempts'
```

If PR checks are missing, look at the deliveries first (tunnel down = no 200),
then at the multibranch scan log in Jenkins.

Note: the five `services/*` jobs all report under the same context name
(`continuous-integration/jenkins/branch`), so GitHub shows only the latest of
them. Check the five jobs in Jenkins, not just the one GitHub shows.

### 1.8 Handy extras

```bash
# Open the repo, a PR, or the current branch on GitHub
gh browse
gh browse --branch develop

# Raw JSON for anything, filtered with --jq
gh pr view <number> --json state,mergedAt,mergeCommit --jq '"\(.state) \(.mergeCommit.oid[0:7])"'

# Issues, if used for the roadmap items
gh issue list
gh issue create --title "phase 6: pin the Jenkins base image" --label enhancement
```

## 2. Docker CLI

### Jenkins container

```bash
# List running containers
docker ps

# Display Jenkins container logs
docker logs jenkins-controller

# Follow Jenkins logs in real time
docker logs -f jenkins-controller

# Execute a command inside the Jenkins container
docker exec jenkins-controller <command>
```

### Jenkins persistent volume

```bash
# Inspect the Jenkins persistent volume
docker volume inspect jcasc_jenkins_home
```

## 3. Jenkins Plugin CLI

```bash
# List installed plugins and their versions
docker exec jenkins-controller jenkins-plugin-cli --list

# Check whether a specific plugin file exists
docker exec jenkins-controller \
  ls -lh /var/jenkins_home/plugins/job-dsl.jpi
```

**Note:** `jenkins-plugin-cli` is used for plugin management. It is different from the Jenkins administrative CLI (`jenkins-cli.jar`).
