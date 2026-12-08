#!/usr/bin/env bash

# ============================================================
# Repository: JFKTBonny/jenkins-as-code
# Purpose: Manage GitHub branch protection as code.
#
# IMPORTANT:
# This file defines the DESIRED security policy.
# It does not represent the current GitHub configuration.
# ============================================================

set -Eeuo pipefail

# -------------------------
# Repository configuration
# -------------------------

DRY_RUN=true

REPO_OWNER="JFKTBonny"
REPO_NAME="jenkins-as-code"
REPO="${REPO_OWNER}/${REPO_NAME}"

# Only these branches may be modified by this script.
PROTECTED_BRANCHES=("main" "develop")

# -------------------------
# Backup configuration
# -------------------------

# Centralized system backup directory.
SYSTEM_BACKUP_ROOT="$HOME/BACKUPS"

# Dedicated location for Jenkins-as-Code backups.
BACKUP_DIR="$SYSTEM_BACKUP_ROOT/JCasC/branch-protection"

# -------------------------
# Desired branch policies
# -------------------------

# Pull requests must be used for both branches.
REQUIRE_PULL_REQUESTS=true

# Require Jenkins validation.
# The context name below was verified against real PR status checks.
REQUIRE_JENKINS_CHECK=true
JENKINS_CHECK_CONTEXT="continuous-integration/jenkins/pr-head"
REQUIRE_STRICT_STATUS_CHECKS=true

# Approval requirements.
# develop needs no approval so the (single) maintainer can merge
# their own feature branches; main still requires one.
DEVELOP_APPROVALS=0
MAIN_APPROVALS=1

# Review requirements.
DISMISS_STALE_REVIEWS=true
REQUIRE_CODE_OWNER_REVIEWS=false
REQUIRE_LAST_PUSH_APPROVAL=false

# Additional branch protection.
ENFORCE_ADMINS=true
REQUIRE_CONVERSATION_RESOLUTION=true

# Prevent destructive operations.
ALLOW_FORCE_PUSHES=false
ALLOW_DELETIONS=false

# Optional security controls.
REQUIRE_SIGNED_COMMITS=false
REQUIRE_LINEAR_HISTORY=false

# CODEOWNERS approval is disabled until a CODEOWNERS
# file and an appropriate review process exist.


# ============================================================
# Display desired branch protection policy
# ============================================================

show_desired_policy() {

    for branch in "${PROTECTED_BRANCHES[@]}"; do

        local approvals

        if [[ "$branch" == "main" ]]; then
            approvals="$MAIN_APPROVALS"
        else
            approvals="$DEVELOP_APPROVALS"
        fi

        echo
        echo "======================================"
        echo "Branch: $branch"
        echo "Repository: $REPO"
        echo "======================================"

        echo "Pull requests required: $REQUIRE_PULL_REQUESTS"
        echo "Required approvals: $approvals"
        echo "Dismiss stale reviews: $DISMISS_STALE_REVIEWS"
        echo "Require last push approval: $REQUIRE_LAST_PUSH_APPROVAL"
        echo "Conversation resolution: $REQUIRE_CONVERSATION_RESOLUTION"
        echo "Enforce administrators: $ENFORCE_ADMINS"
        echo "Allow force pushes: $ALLOW_FORCE_PUSHES"
        echo "Allow deletions: $ALLOW_DELETIONS"
        echo "Require signed commits: $REQUIRE_SIGNED_COMMITS"
        echo "Require linear history: $REQUIRE_LINEAR_HISTORY"
        echo "Require CODEOWNERS reviews: $REQUIRE_CODE_OWNER_REVIEWS"
        echo "Require Jenkins check: $REQUIRE_JENKINS_CHECK"

    done
}


# ============================================================
# Dry-run execution mode
# ============================================================

show_execution_mode() {

    if [[ "$DRY_RUN" == "true" ]]; then
        echo "Execution mode: DRY-RUN"
        echo "No GitHub settings will be modified."
    else
        echo "Execution mode: APPLY"
    fi
}


# ============================================================
# Inspect actual GitHub branch protection
# ============================================================

inspect_actual_state() {

    echo
    echo "========== ACTUAL GITHUB STATE =========="

    for branch in "${PROTECTED_BRANCHES[@]}"; do

        echo
        echo "Inspecting branch: $branch"

        local protection

        if ! protection=$(gh api \
            "repos/$REPO/branches/$branch/protection"); then
            echo "ERROR: Could not retrieve protection for $branch"
            return 1
        fi

        echo "$protection" | jq '{
            pull_requests_required:
                (.required_pull_request_reviews != null),

            required_approvals:
                (.required_pull_request_reviews.required_approving_review_count // 0),

            dismiss_stale_reviews:
                (.required_pull_request_reviews.dismiss_stale_reviews // false),

            require_last_push_approval:
                (.required_pull_request_reviews.require_last_push_approval // false),

            enforce_admins:
                .enforce_admins.enabled,

            conversation_resolution:
                .required_conversation_resolution.enabled,

            allow_force_pushes:
                .allow_force_pushes.enabled,

            allow_deletions:
                .allow_deletions.enabled,

            signed_commits:
                .required_signatures.enabled,

            linear_history:
                .required_linear_history.enabled,

            required_status_checks:
                .required_status_checks
        }'

        compare_branch_state "$branch" "$protection"

    done
}


# ============================================================
# Backup actual GitHub branch protection
# ============================================================

backup_actual_state() {

    local timestamp
    local backup_path
    local branch
    local temp_file=""

    timestamp=$(date +%Y%m%d_%H%M%S)
    backup_path="$BACKUP_DIR/$timestamp"

    # Create the dedicated backup hierarchy.
    mkdir -p "$BACKUP_DIR" || {
        echo "ERROR: Cannot create backup directory."
        return 1
    }

    chmod 700 "$BACKUP_DIR" || {
        echo "ERROR: Cannot secure backup directory."
        return 1
    }

    # Never overwrite an existing backup.
    mkdir "$backup_path" || {
        echo "ERROR: Cannot create unique backup directory: $backup_path"
        return 1
    }

    chmod 700 "$backup_path" || {
        echo "ERROR: Cannot secure timestamped backup directory."
        rmdir "$backup_path"
        return 1
    }

    for branch in "${PROTECTED_BRANCHES[@]}"; do

        echo
        echo "Backing up branch: $branch"

        temp_file=$(mktemp "$backup_path/${branch}.XXXXXX") || {
            echo "ERROR: Cannot create temporary backup file."
            rm -rf -- "$backup_path"
            return 1
        }

        # Retrieve current GitHub protection configuration.
        if ! gh api \
            "repos/$REPO/branches/$branch/protection" > "$temp_file"; then

            echo "ERROR: Could not retrieve protection for $branch."

            rm -f -- "$temp_file"
            rm -rf -- "$backup_path"
            return 1
        fi

        # Validate JSON and expected GitHub API structure.
        if ! jq -e '
            type == "object"
            and (.enforce_admins | type == "object" and has("enabled"))
            and (.allow_force_pushes | type == "object" and has("enabled"))
            and (.allow_deletions | type == "object" and has("enabled"))
            and (
                .required_pull_request_reviews == null
                or (.required_pull_request_reviews | type == "object")
            )
        ' "$temp_file" > /dev/null; then

            echo "ERROR: Invalid branch protection JSON for $branch."

            rm -f -- "$temp_file"
            rm -rf -- "$backup_path"
            return 1
        fi

        # Restrict backup file permissions.
        chmod 600 "$temp_file" || {
            echo "ERROR: Cannot secure backup file."
            rm -f -- "$temp_file"
            rm -rf -- "$backup_path"
            return 1
        }

        # Atomic rename after successful retrieval and validation.
        mv "$temp_file" "$backup_path/${branch}.json" || {
            echo "ERROR: Cannot finalize backup for $branch."
            rm -f -- "$temp_file"
            rm -rf -- "$backup_path"
            return 1
        }

        temp_file=""

    done

    # Record backup metadata.
    cat > "$backup_path/manifest.txt" <<EOF
Repository: $REPO
Backup timestamp: $timestamp
Branches: ${PROTECTED_BRANCHES[*]}
EOF

    chmod 600 "$backup_path/manifest.txt" || {
        echo "ERROR: Cannot secure backup manifest."
        rm -rf -- "$backup_path"
        return 1
    }
    # Make the successful backup path available to other functions.
    LAST_BACKUP_PATH="$backup_path"

    echo
    echo "Backup completed successfully."
    echo "Location: $backup_path"
}


# ============================================================
# Validate execution environment
# ============================================================

validate_environment() {

    echo "Validating execution environment..."

    # 1. Check GitHub CLI availability.
    if ! command -v gh >/dev/null 2>&1; then
        echo "ERROR: GitHub CLI (gh) is not installed."
        return 1
    fi

    # 2. Check GitHub authentication.
    if ! gh auth status >/dev/null 2>&1; then
        echo "ERROR: GitHub CLI is not authenticated."
        return 1
    fi

    # 3. Check jq availability.
    if ! command -v jq >/dev/null 2>&1; then
        echo "ERROR: jq is not installed."
        return 1
    fi

    # 4. Verify the expected repository exists.
    if ! gh repo view "$REPO" >/dev/null 2>&1; then
        echo "ERROR: Cannot access repository: $REPO"
        return 1
    fi

    # 5. Validate the branch allowlist.
    for branch in "${PROTECTED_BRANCHES[@]}"; do

        case "$branch" in
            main|develop)
                ;;
            *)
                echo "ERROR: Unauthorized branch: $branch"
                return 1
                ;;
        esac

    done

    echo "Environment validation successful."
}


# ============================================================
# Compare actual state with desired state
# ============================================================

compare_branch_state() {

    local branch="$1"
    local actual_json="$2"
    local approvals

    if [[ "$branch" == "main" ]]; then
        approvals="$MAIN_APPROVALS"
    else
        approvals="$DEVELOP_APPROVALS"
    fi

    # Extract the relevant actual settings.
    local actual_state

    actual_state=$(jq -c --arg context "$JENKINS_CHECK_CONTEXT" '{
        require_code_owner_reviews:
            (.required_pull_request_reviews.require_code_owner_reviews // false),
        pull_requests_required:
            (.required_pull_request_reviews != null),

        required_approvals:
            (.required_pull_request_reviews.required_approving_review_count // 0),

        dismiss_stale_reviews:
            (.required_pull_request_reviews.dismiss_stale_reviews // false),

        require_last_push_approval:
            (.required_pull_request_reviews.require_last_push_approval // false),

        enforce_admins:
            .enforce_admins.enabled,

        conversation_resolution:
            .required_conversation_resolution.enabled,

        allow_force_pushes:
            .allow_force_pushes.enabled,

        allow_deletions:
            .allow_deletions.enabled,

        signed_commits:
            .required_signatures.enabled,

        linear_history:
            .required_linear_history.enabled,

        required_jenkins_check:
            ((.required_status_checks.contexts // []) | index($context) != null)
    }' <<< "$actual_json")

    # Construct the desired state.
    local desired_state

    desired_state=$(jq -cn \
        --argjson codeowners "$REQUIRE_CODE_OWNER_REVIEWS" \
        --argjson jenkins_check "$REQUIRE_JENKINS_CHECK" \
        --argjson approvals "$approvals" \
        --argjson pr "$REQUIRE_PULL_REQUESTS" \
        --argjson stale "$DISMISS_STALE_REVIEWS" \
        --argjson lastpush "$REQUIRE_LAST_PUSH_APPROVAL" \
        --argjson admins "$ENFORCE_ADMINS" \
        --argjson conversation "$REQUIRE_CONVERSATION_RESOLUTION" \
        --argjson force "$ALLOW_FORCE_PUSHES" \
        --argjson deletions "$ALLOW_DELETIONS" \
        --argjson signatures "$REQUIRE_SIGNED_COMMITS" \
        --argjson linear "$REQUIRE_LINEAR_HISTORY" \
        '{
            pull_requests_required: $pr,
            required_approvals: $approvals,
            dismiss_stale_reviews: $stale,
            require_last_push_approval: $lastpush,
            enforce_admins: $admins,
            require_code_owner_reviews: $codeowners,
            conversation_resolution: $conversation,
            allow_force_pushes: $force,
            allow_deletions: $deletions,
            signed_commits: $signatures,
            linear_history: $linear,
            required_jenkins_check: $jenkins_check
        }')

    echo
    echo "Comparing branch: $branch"

    if [[ "$(jq -S -c . <<< "$actual_state")" == "$(jq -S -c . <<< "$desired_state")" ]]; then
        echo "RESULT: Branch already matches desired state."
    else
        echo "RESULT: Differences detected."

        diff -u \
            <(jq --sort-keys . <<< "$actual_state") \
            <(jq --sort-keys . <<< "$desired_state") || true
    fi
}


# ============================================================
# Update pull request review protection
# ============================================================

update_review_protection() {

    local branch="$1"
    local approvals

    case "$branch" in
        main)
            approvals="$MAIN_APPROVALS"
            ;;
        develop)
            approvals="$DEVELOP_APPROVALS"
            ;;
        *)
            echo "ERROR: Unprotected branch: $branch"
            return 1
            ;;
    esac

    if [[ "$DRY_RUN" == "true" ]]; then
        echo "DRY-RUN: Would update review settings for $branch."
        return 0
    fi

    gh api --method PATCH \
        "repos/$REPO/branches/$branch/protection/required_pull_request_reviews" \
        -F "required_approving_review_count=$approvals" \
        -F "dismiss_stale_reviews=$DISMISS_STALE_REVIEWS" \
        -F "require_code_owner_reviews=$REQUIRE_CODE_OWNER_REVIEWS" \
        -F "require_last_push_approval=$REQUIRE_LAST_PUSH_APPROVAL" \
        >/dev/null
}


# ============================================================
# Update conversation resolution protection
# ============================================================

update_conversation_resolution() {

    local branch="$1"
    local backup_file
    local payload

    case "$branch" in
        main|develop)
            ;;
        *)
            echo "ERROR: Unprotected branch: $branch"
            return 1
            ;;
    esac

    if [[ "$DRY_RUN" == "true" ]]; then
        echo "DRY-RUN: Would enable conversation resolution for $branch."
        return 0
    fi

    backup_file="$LAST_BACKUP_PATH/$branch.json"

    if [[ ! -f "$backup_file" ]]; then
        echo "ERROR: Backup file not found: $backup_file"
        return 1
    fi

    payload=$(jq '{
        required_status_checks: .required_status_checks,
        enforce_admins: .enforce_admins.enabled,
        required_pull_request_reviews: (
            if .required_pull_request_reviews == null then
                null
            else
                {
                    dismiss_stale_reviews: .required_pull_request_reviews.dismiss_stale_reviews,
                    require_code_owner_reviews: .required_pull_request_reviews.require_code_owner_reviews,
                    required_approving_review_count: .required_pull_request_reviews.required_approving_review_count,
                    require_last_push_approval: .required_pull_request_reviews.require_last_push_approval
                }
            end
        ),
        restrictions: .restrictions,
        required_linear_history: .required_linear_history.enabled,
        allow_force_pushes: .allow_force_pushes.enabled,
        allow_deletions: .allow_deletions.enabled,
        block_creations: .block_creations.enabled,
        required_conversation_resolution: true,
        lock_branch: .lock_branch.enabled,
        allow_fork_syncing: .allow_fork_syncing.enabled
    }' "$backup_file") || {
        echo "ERROR: Could not generate payload for $branch."
        return 1
    }

    gh api --method PUT \
        "repos/$REPO/branches/$branch/protection" \
        --input - <<< "$payload" > /dev/null || {
        echo "ERROR: Could not update protection for $branch."
        return 1
    }

    echo "Conversation resolution enabled for $branch."
}

# ============================================================
# Update Jenkins status-check protection
# ============================================================

update_jenkins_status_check() {

    local branch="$1"
    local backup_file
    local contexts
    local payload

    case "$branch" in
        main|develop)
            ;;
        *)
            echo "ERROR: Unprotected branch: $branch"
            return 1
            ;;
    esac

    if [[ "$DRY_RUN" == "true" ]]; then
        echo "DRY-RUN: Would require Jenkins check for $branch."
        return 0
    fi

    backup_file="$LAST_BACKUP_PATH/$branch.json"

    if [[ ! -f "$backup_file" ]]; then
        echo "ERROR: Backup file not found: $backup_file"
        return 1
    fi

    contexts=$(jq -c \
        --arg context "$JENKINS_CHECK_CONTEXT" \
        '((.required_status_checks.contexts // []) + [$context] | unique)' \
        "$backup_file") || {
        echo "ERROR: Could not retrieve existing status checks."
        return 1
    }

    payload=$(jq \
        --argjson strict "$REQUIRE_STRICT_STATUS_CHECKS" \
        --argjson contexts "$contexts" \
        '{
            required_status_checks: {
                strict: $strict,
                contexts: $contexts
            },
            enforce_admins: .enforce_admins.enabled,
            required_pull_request_reviews: (
                if .required_pull_request_reviews == null then
                    null
                else
                    {
                        dismiss_stale_reviews: .required_pull_request_reviews.dismiss_stale_reviews,
                        require_code_owner_reviews: .required_pull_request_reviews.require_code_owner_reviews,
                        required_approving_review_count: .required_pull_request_reviews.required_approving_review_count,
                        require_last_push_approval: .required_pull_request_reviews.require_last_push_approval
                    }
                end
            ),
            restrictions: .restrictions,
            required_linear_history: .required_linear_history.enabled,
            allow_force_pushes: .allow_force_pushes.enabled,
            allow_deletions: .allow_deletions.enabled,
            block_creations: .block_creations.enabled,
            required_conversation_resolution: (.required_conversation_resolution.enabled // false),
            lock_branch: .lock_branch.enabled,
            allow_fork_syncing: .allow_fork_syncing.enabled
        }' "$backup_file") || {
        echo "ERROR: Could not generate status-check payload."
        return 1
    }

    gh api --method PUT \
        "repos/$REPO/branches/$branch/protection" \
        --input - <<< "$payload" > /dev/null || {
        echo "ERROR: Could not update Jenkins check for $branch."
        return 1
    }

    echo "Jenkins status check enabled for $branch."
}


# ============================================================
# Main entry point
# ============================================================

case "${1:-}" in

    --backup-only)
        echo "Execution mode: BACKUP ONLY"

        validate_environment || exit 1

        backup_actual_state || {
            echo "ERROR: Backup operation failed."
            exit 1
        }

        exit 0
        ;;

    --apply-review-settings)
        echo "Execution mode: APPLY REVIEW SETTINGS (main only)"

        validate_environment || exit 1

        echo "Creating mandatory pre-change backup..."

        backup_actual_state || {
            echo "ERROR: Backup failed. No changes will be applied."
            exit 1
        }

        read -r -p "Apply review settings to main? Type APPLY to continue: " confirmation

        if [[ "$confirmation" != "APPLY" ]]; then
            echo "Operation cancelled. No changes applied."
            exit 0
        fi

        # Enable writes only after successful backup and explicit confirmation.
        DRY_RUN=false


        update_review_protection "main" || {
            echo "ERROR: Review update failed for main."
            exit 1
        }

        echo
        echo "Verifying updated GitHub settings..."

        inspect_actual_state || exit 1

        show_desired_policy
        ;;

    --apply-conversation-resolution)
        echo "Execution mode: APPLY CONVERSATION RESOLUTION"

        validate_environment || exit 1

        echo "Creating mandatory pre-change backup..."

        backup_actual_state || {
            echo "ERROR: Backup failed. No changes will be applied."
            exit 1
        }

        read -r -p "Enable conversation resolution on main and develop? Type APPLY to continue: " confirmation

        if [[ "$confirmation" != "APPLY" ]]; then
            echo "Operation cancelled. No changes applied."
            exit 0
        fi

        # Enable writes only after successful backup and explicit confirmation.
        DRY_RUN=false

        update_conversation_resolution "main" || {
            echo "ERROR: Conversation resolution update failed for main."
            exit 1
        }

        update_conversation_resolution "develop" || {
            echo "ERROR: Conversation resolution update failed for develop."
            exit 1
        }

        echo
        echo "Verifying updated GitHub settings..."

        inspect_actual_state || exit 1

        show_desired_policy
        ;;

    --apply-jenkins-check)
        echo "Execution mode: APPLY JENKINS STATUS CHECK"

        validate_environment || exit 1

        echo "Creating mandatory pre-change backup..."

        backup_actual_state || {
            echo "ERROR: Backup failed. No changes will be applied."
            exit 1
        }

        read -r -p "Require Jenkins check on main and develop? Type APPLY to continue: " confirmation

        if [[ "$confirmation" != "APPLY" ]]; then
            echo "Operation cancelled. No changes applied."
            exit 0
        fi

        # Enable writes only after successful backup and explicit confirmation.
        DRY_RUN=false

        update_jenkins_status_check "main" || {
            echo "ERROR: Jenkins check update failed for main."
            exit 1
        }

        update_jenkins_status_check "develop" || {
            echo "ERROR: Jenkins check update failed for develop."
            exit 1
        }

        echo
        echo "Verifying updated GitHub settings..."

        inspect_actual_state || exit 1

        show_desired_policy
        ;;

    "")
        # Normal dry-run execution.
        validate_environment || exit 1

        show_execution_mode

        inspect_actual_state || exit 1

        show_desired_policy
        ;;

    *)
        echo "ERROR: Unknown argument: $1"
        echo "Usage: $0 [--backup-only | --apply-review-settings | --apply-conversation-resolution | --apply-jenkins-check]"
        echo "  --apply-review-settings only changes main; develop is left as is."
        exit 1
        ;;

esac
