cat > docs/architecture.md <<'EOF'

# Jenkins-as-Code Architecture

## 1. Project Overview

This project provides a containerized Jenkins deployment managed through
Jenkins Configuration as Code (JCasC).

The objective is to make Jenkins configuration reproducible, maintainable,
and easier to deploy and recover.

## 2. Architecture Components

### Jenkins Controller

- Runs as a Docker container.
- Container name: `jenkins-controller`.
- Compose service: `jenkins`.
- Custom image: `custom-jenkins:1.0`.
- HTTP endpoint: `http://localhost:8090/jenkins/`.
- Uses a persistent Docker volume: `jcasc_jenkins_home`.

### Jenkins Configuration as Code

Jenkins configuration is maintained in YAML files:

- `casc/jenkins.yaml`: Jenkins core configuration, security and authorization.
- `casc/docker-cloud.yaml`: Docker Cloud and agent templates.

JCasC is loaded from:

`/var/jenkins_home/casc_configs`

### Docker Cloud Agents

The controller provisions specialized, ephemeral Docker agents.

| Agent          | Image                               | Label             |
| -------------- | ----------------------------------- | ----------------- |
| Python         | santonix/jenkins-agent-python:local | python            |
| Node.js        | santonix/jenkins-agent-node:local   | node              |
| Java/Maven     | santonix/jenkins-agent-java:local   | java              |
| Docker Builder | santonix/jenkins-agent-docker:local | container-builder |

Each agent template is configured with one executor.

The Docker Builder agent has access to the Docker socket and is intended
for trusted jobs only.

### Docker Networking

The controller and agents communicate through the Docker network:

`jenkins-network`

The Docker socket is mounted into the controller to allow Docker Cloud
to provision agent containers.

## 3. Persistent Storage

Jenkins data is stored in the named Docker volume:

`jcasc_jenkins_home`

The volume preserves Jenkins configuration, users, jobs, plugins,
credentials and other Jenkins runtime data across container restarts
and recreations.

## 4. Project Directory Structure

```text
JCasC/
├── agents/
│   ├── docker-builder/
│   ├── java/
│   ├── node/
│   └── python/
├── casc/
│   ├── docker-cloud.yaml
│   └── jenkins.yaml
├── docs/
├── plugins/
│   └── plugins.txt
├── scripts/
├── .env.example
├── .gitignore
├── Dockerfile
├── docker-compose.yaml
├── README.md
└── notes.txt
```

## 5. Security Considerations

- Credentials are supplied through environment variables.
- Actual environment files are excluded from Git.
- Jenkins users have separate authorization levels.
- The developer account follows least-privilege principles.
- Docker socket access is privileged and must be restricted to trusted jobs.

## 6. High-Level Architecture Flow

1. Docker Compose starts the Jenkins controller.
2. Jenkins loads its configuration through JCasC.
3. Jenkins initializes authentication and authorization.
4. Docker Cloud provisions agents when jobs request matching labels.
5. Agents execute workloads and terminate when no longer needed.
6. Jenkins data persists in the named Docker volume.
   EOF
