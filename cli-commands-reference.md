# CLI Commands Reference

Useful command-line operations for the Jenkins-as-Code project.

## 1. GitHub CLI (`gh`)

### Pull requests

```bash
# List the repository's pull requests, including closed and merged ones
gh pr list --state all --limit 10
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
