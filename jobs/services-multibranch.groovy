// One multibranch job per sample service. Each job builds
// services/<app>/Jenkinsfile; the pipeline itself works inside
// services/<app> (see SERVICE_DIR in the Jenkinsfile).
//
// main is not built yet: its stages push to a registry and deploy to
// Kubernetes, and both are still placeholders.
def services = ['dotnet', 'golang', 'java-springboot', 'nodejs', 'python']

folder('services') {
    displayName('Services')
    description('DevSecOps pipelines for the sample services in services/')
}

services.each { app ->
    multibranchPipelineJob("services/${app}") {
        description("DevSecOps pipeline for services/${app}")

        branchSources {
            branchSource {
                source {
                    github {
                        id("services-${app}-github-source")
                        apiUri('https://api.github.com')
                        credentialsId('github-branch-source-token')
                        repoOwner('JFKTBonny')
                        repository('jenkins-as-code')
                        repositoryUrl('https://github.com/JFKTBonny/jenkins-as-code')
                        configuredByUrl(false)

                        traits {
                            gitHubBranchDiscovery {
                                strategyId(1)  // exclude branches that are also filed as PRs
                            }
                            gitHubPullRequestDiscovery {
                                strategyId(2)
                            }
                            headWildcardFilter {
                                includes('develop feature/* PR-*')
                                excludes('')
                            }
                        }
                    }
                }
            }
        }

        factory {
            workflowBranchProjectFactory {
                scriptPath("services/${app}/Jenkinsfile")
            }
        }

        orphanedItemStrategy {
            discardOldItems {
                daysToKeep(-1)
                numToKeep(3)
            }
        }

        triggers {
            periodicFolderTrigger {
                interval('1d')  // fallback only: webhooks trigger builds
            }
        }
    }
}
