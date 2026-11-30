pipeline {
    agent {
        label 'python'
    }

    options {
        timeout(time: 10, unit: 'MINUTES')
    }

    stages {

        stage('Checkout') {
            steps {
                checkout scm
            }
        }

        stage('Validate Shell Scripts') {
            steps {
                sh '''
                    set -e

                    echo "Validating shell scripts..."

                    find scripts -type f -name "*.sh" \
                        -print0 | xargs -0 -r -n1 bash -n

                    echo "All shell scripts passed syntax validation."
                '''
            }
        }

        stage('Validate Repository') {
            steps {
                sh '''
                    set -e

                    test -f README.md
                    test -d docs
                    test -d scripts

                    echo "Repository structure is valid."
                '''
            }
        }
    }

    post {
        success {
            echo 'PR validation succeeded!'
        }

        failure {
            echo 'PR validation failed!'
        }

        always {
            echo 'Pipeline execution completed.'
        }
    }
}