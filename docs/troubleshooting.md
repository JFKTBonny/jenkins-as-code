cat > docs/troubleshooting.md <<'EOF'

# Jenkins Troubleshooting Guide

## 1. Jenkins Container Is Not Running

Check container status:

```bash
docker compose ps
```

Inspect logs:

```bash
docker compose logs --tail=100 jenkins
```

Try starting Jenkins:

```bash
./scripts/start.sh
```

## 2. Jenkins HTTP Endpoint Is Not Responding

Check the endpoint:

```bash
curl -I --max-time 10 \
  http://localhost:8090/jenkins/login
```

Inspect Jenkins logs:

```bash
docker compose logs -f jenkins
```

Check port mapping:

```bash
docker compose ps
```

## 3. Jenkins Configuration as Code Failure

Inspect startup logs:

```bash
docker compose logs jenkins
```

Check configuration files:

```bash
ls -lh casc/
```

Validate Docker Compose configuration:

```bash
docker compose config --quiet
```

Pay particular attention to YAML indentation, property names,
plugin compatibility, and environment variable references.

## 4. Docker Cloud Cannot Provision Agents

Inspect Docker Cloud configuration:

```bash
cat casc/docker-cloud.yaml
```

Check Docker socket:

```bash
stat /var/run/docker.sock
```

Check Docker network:

```bash
docker network inspect jenkins-network
```

Inspect running containers:

```bash
docker ps -a
```

Verify that agent images exist:

```bash
docker images
```

Check Jenkins logs for provisioning and connection errors.

## 5. Agent Cannot Connect to Jenkins

Check:

- Agent template configuration.
- Jenkins controller availability.
- Docker network membership.
- JNLP agent configuration.
- Agent connection logs.

Inspect container logs:

```bash
docker logs <agent-container-name>
```

## 6. Docker Builder Agent Permission Problems

Check Docker socket group:

```bash
stat -c 'Group: %G | GID: %g' /var/run/docker.sock
```

Check the Docker Builder container's group membership:

```bash
docker inspect <agent-container-name>
```

Confirm that the configured supplementary group matches the
Docker socket group ID.

## 7. Jenkins Authentication Problems

Check Jenkins startup logs:

```bash
docker compose logs --tail=100 jenkins
```

Verify environment variable names without displaying their values:

```bash
grep -E '^[A-Z_]+=' .env | cut -d= -f1
```

Confirm that the administrator and developer accounts are configured
correctly in the JCasC files.

Never print actual passwords into shared logs or documentation.

## 8. Backup or Restore Failure

Verify the backup archive:

```bash
tar -tzf <backup-file> >/dev/null
echo "Exit code: $?"
```

Check backup permissions:

```bash
ls -lh ~/BACKUPS/
```

Check available disk space:

```bash
df -h
```

Inspect the backup and restore script output before attempting
another operation.

Preserve the pre-restore safety archive whenever recovery is required.

## 9. General Diagnostic Commands

```bash
docker compose ps
docker compose logs --tail=100 jenkins
docker volume inspect jcasc_jenkins_home
docker network inspect jenkins-network
docker system df
df -h
```

## 10. Important Warning

Do not use `docker compose down -v` as a routine troubleshooting command.

It can delete the persistent Jenkins volume and cause data loss.
EOF
