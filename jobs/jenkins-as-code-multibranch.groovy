multibranchPipelineJob('jenkins-as-code-multibranch') {
    branchSources {
        branchSource {
            source {
                github {
                    id('jenkins-as-code-github-source')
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
                    }
                }
            }
        }
    }

    factory {
        workflowBranchProjectFactory {
            scriptPath('Jenkinsfile')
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
            interval('15m')  // fallback only: webhooks trigger builds
        }
    }
}
