pipelineJob('node-agent-test') {
    description('')
    keepDependencies(false)

    definition {
        cps {
            script("""pipeline {
    agent {
        label 'node'
    }

    stages {
        stage('Verify Node') {
            steps {
                sh '''
                    node --version
                    npm --version
                    id
                '''
            }
        }
    }
}""")
            sandbox()
        }
    }
}