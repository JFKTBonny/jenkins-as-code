pipeline {
    agent {
        label 'python'
    }

    options {
        timeout(time: 10, unit: 'MINUTES')
        buildDiscarder(logRotator(numToKeepStr: '3'))
    }

    stages {

        stage('Checkout') {
            steps {
                checkout scm
            }
        }

        stage('Install Linters') {
            steps {
                // Pinned linters in a throwaway venv: the agent image stays unchanged
                sh '''
                    set -e

                    python3 -m venv .lint-venv
                    . .lint-venv/bin/activate
                    pip install --quiet --disable-pip-version-check \
                        shellcheck-py==0.10.0.1 \
                        yamllint==1.35.1
                '''
            }
        }

        stage('Validate Shell Scripts') {
            steps {
                // shellcheck also catches a shebang that is not on line 1 (SC1128)
                sh '''
                    set -e

                    echo "Validating shell scripts..."

                    . .lint-venv/bin/activate
                    find scripts services/infra -type f -name "*.sh" \
                        -print0 | xargs -0 -r shellcheck -S warning

                    echo "All shell scripts passed shellcheck."
                '''
            }
        }

        stage('Validate YAML') {
            steps {
                sh '''
                    set -e

                    . .lint-venv/bin/activate
                    yamllint casc docker-compose.yaml services/compose.yaml .yamllint

                    echo "YAML files passed yamllint."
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