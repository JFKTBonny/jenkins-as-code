// Smoke-test jobs: one per Docker Cloud agent label.
// Each job only proves that the agent starts and has its toolchain.
def agentTests = [
    'python-agent-test': [
        label: 'python',
        stage: 'Verify Python Agent',
        commands: '''
            echo "Agent hostname:"
            hostname

            echo "Python version:"
            python3 --version

            echo "Pip version:"
            pip3 --version

            echo "Agent identity:"
            id
        ''',
    ],
    'node-agent-test': [
        label: 'node',
        stage: 'Verify Node',
        commands: '''
            node --version
            npm --version
            id
        ''',
    ],
    'java-agent-test': [
        label: 'java',
        stage: 'Verify Java and Maven',
        commands: '''
            java -version
            mvn --version
            id
        ''',
    ],
    'agent-docker-builder-test': [
        label: 'container-builder',
        stage: 'Verify Docker access',
        commands: '''
            id
            ls -l /var/run/docker.sock
            docker version
            docker info
        ''',
    ],
]

agentTests.each { jobName, cfg ->
    pipelineJob(jobName) {
        description("Smoke test for the '${cfg.label}' Docker agent")

        logRotator {
            numToKeep(3)
        }

        definition {
            cps {
                script("""pipeline {
    agent {
        label '${cfg.label}'
    }

    stages {
        stage('${cfg.stage}') {
            steps {
                sh '''${cfg.commands}'''
            }
        }
    }
}""")
                sandbox()
            }
        }
    }
}
