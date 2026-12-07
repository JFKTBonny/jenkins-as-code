pipelineJob('java-agent-test') {
    description('')
    keepDependencies(false)

    definition {
        cps {
            script("""pipeline {
    agent {
        label 'java'
    }

    stages {
        stage('Verify Java and Maven') {
            steps {
                sh '''
                    java -version
                    mvn --version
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