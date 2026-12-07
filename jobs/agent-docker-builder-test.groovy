pipelineJob('agent-docker-builder-test') {
    description('')
    keepDependencies(false)

    definition {
        cps {
            script("""pipeline {
    agent {
        label 'container-builder'
    }

    stages {
        stage('Verify Docker access') {
            steps {
                sh '''
                    id
                    ls -l /var/run/docker.sock
                    docker version
                    docker info
                '''
            }
        }
    }
}""")
            sandbox()
        }
    }
}