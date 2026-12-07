pipelineJob('python-agent-test') {
    description('')
    keepDependencies(false)

    definition {
        cps {
            script("""pipeline {
    agent {
        label 'python'
    }

    stages {
        stage('Verify Python Agent') {
            steps {
                sh '''
                    echo "Agent hostname:"
                    hostname

                    echo "Python version:"
                    python3 --version

                    echo "Pip version:"
                    pip3 --version

                    echo "Agent identity:"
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