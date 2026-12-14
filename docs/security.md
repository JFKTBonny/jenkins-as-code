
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

The multibranch job deliberately does not discover pull requests from
forks. Keep it that way: a fork PR could otherwise run code on an agent
with Docker socket access.

## 6. Network Security

The Jenkins controller and Docker agents communicate through the
dedicated Docker network:

`jenkins-network`

Only required communication ports should be exposed:

| Port | Bound to | Purpose |
|---|---|---|
| 8090 | `127.0.0.1` | Local Jenkins access and lifecycle scripts |
| 443 | `127.0.0.1` | Local HTTPS testing through nginx |
| 50000 | not published | Inbound agents, internal network only |

The home router blocks inbound ports 80 and 443.

### Public Access

Public traffic reaches Jenkins only through the Cloudflare Tunnel, an
outbound connection started by the `cloudflared` container:

- TLS from browsers ends at Cloudflare; Cloudflare to nginx is HTTPS
  with the Let's Encrypt certificate (mode **Full (strict)**).
- Cloudflare Access is recommended in front of `/jenkins/`, with a
  bypass rule for `/jenkins/github-webhook/` only.
- The tunnel token in `.env` grants control of the tunnel. Treat it as
  a password.

The **Afro Market shop** is a second public site on the same host
(`https://afro-shop.bonnyzone.site/`, see `services/README.md`):

- It uses its own tunnel and token (`SHOP_TUNNEL_TOKEN` in `services/.env`,
  git-ignored). Revoking one tunnel does not affect the other.
- Its containers sit on their own networks. None is on `jenkins-network`,
  and none mounts the Docker socket. The shop's `cloudflared` can reach only
  the shop gateway.
- It is meant to be public, so there is no Cloudflare Access in front of it.
  Instead: a strong `ADMIN_PASSWORD` for the back-office, rate limits per
  visitor, scrypt-hashed shopper passwords, a CSRF token on every change,
  and a strict Content-Security-Policy. Payments are fake: no card data.
- **Always Use HTTPS** must be on in Cloudflare. The session cookie is
  HTTPS-only (`COOKIE_SECURE=true`), and the gateway sends HSTS.

### GitHub Webhook Signatures

Jenkins verifies every webhook delivery with the shared secret
`GITHUB_WEBHOOK_SECRET` (credential `github-webhook-secret`). The same
value must be configured in the GitHub webhook settings. Unsigned or
wrongly signed deliveries are rejected.

## 7. Backup Security

Jenkins backups contain sensitive configuration and credential data.

The backup and restore scripts create archives with mode `600`, owned by
the user who ran the script, in a `700` backup directory.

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

- Dedicated secret-management integration (e.g. Docker secrets read
  through JCasC `${readFile:...}` instead of environment variables).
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
| Required approvals | 1 | 0 (intentional: single maintainer merges own feature branches) |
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
