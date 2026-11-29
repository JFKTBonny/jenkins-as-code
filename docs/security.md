cat > docs/security.md <<'EOF'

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
  EOF
