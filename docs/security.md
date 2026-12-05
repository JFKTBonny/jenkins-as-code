
# Jenkins Security Model

## 1. Authentication

Jenkins uses local user accounts configured through JCasC.

Two accounts are configured:

- Administrator: full administrative privileges.
- Developer: restricted privileges according to assigned permissions.

Credentials are supplied through environment variables rather than
hardcoded password values in the JCasC configuration.

## 2. Authorization and Least Privilege

The Jenkins global matrix authorization strategy defines permissions.

The developer account receives only the permissions required for
its intended responsibilities.

Administrative privileges remain restricted to the administrator.

Both accounts were tested successfully after the restore operation.

## 3. Secret Management

Sensitive values are maintained in local environment files:

- `.env`
- `.env.tmp`

These files are excluded through `.gitignore`.

The tracked `.env.example` contains placeholder values only.

Never commit:

- Actual passwords
- API tokens
- Private keys
- Jenkins credentials
- Backup archives containing secrets

## 4. Docker Socket Security

The Jenkins controller accesses the Docker daemon through:

`/var/run/docker.sock`

This enables Docker Cloud to provision ephemeral agents.

Docker socket access effectively grants extensive control over the host's
Docker environment. It must therefore be treated as privileged access.

## 5. Docker Builder Agent

The Docker Builder agent has Docker socket access.

Its workload must be restricted to trusted jobs.

Do not allow untrusted pull requests or arbitrary contributor code
to execute on this agent.

## 6. Network Security

The Jenkins controller and Docker agents communicate through the
dedicated Docker network:

`jenkins-network`

Only required communication ports should be exposed.

## 7. Backup Security

Jenkins backups contain sensitive configuration and credential data.

Keep backups outside the Git repository and restrict filesystem access.

Use secure storage when transferring backups to another system.

## 8. GitHub Repository Security

Before publishing:

- Confirm `.env` and `.env.tmp` are ignored.
- Inspect staged files for secrets.
- Never commit backup archives.
- Use `.env.example` for configuration documentation.
- Review repository visibility and access permissions.

## 9. Future Security Improvements

Potential improvements include:

- Dedicated secret-management integration.
- TLS termination and secure external access.
- Restricted Docker daemon access.
- Credential rotation procedures.
- Image vulnerability scanning.
- Software Bill of Materials (SBOM).
- Image signing and verification.
- Automated security checks in CI.

## 10. GitHub Branch Protection

The repository protects two branches:

- `main`
- `develop`

Both branches require pull requests before merging.

### Required Jenkins Validation

Both protected branches require the following Jenkins status check:

`continuous-integration/jenkins/pr-head`

Strict status checks are enabled. Pull requests must be up to date
with their target branch before merging.

### Review Requirements

| Policy | main | develop |
|---|---:|---:|
| Required approvals | 1 | 0 |
| Dismiss stale reviews | Yes | Yes |
| Conversation resolution | Required | Required |
| Administrator enforcement | Enabled | Enabled |

### Additional Restrictions

- Force pushes are disabled.
- Branch deletion is disabled.
- Signed commits are not currently required.
- Linear history is not currently required.
- CODEOWNERS approval is not currently required.

### Policy Automation and Recovery

Branch protection is managed through:

`scripts/repo-branches-security.sh`

The script supports:

- `--backup-only`: Back up current GitHub protection settings.
- `--apply-review-settings`: Apply review requirements.
- `--apply-conversation-resolution`: Enable conversation resolution.
- `--apply-jenkins-check`: Require Jenkins validation.

Every apply operation requires a successful pre-change backup
and explicit `APPLY` confirmation.

Backups are stored outside the repository:

`~/BACKUPS/JCasC/branch-protection`

Never commit these backups to GitHub.
