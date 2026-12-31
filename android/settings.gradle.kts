pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        // Only for Errata's SDK, which is built from its git repository.
        maven("https://jitpack.io") {
            content { includeGroup("com.github.ingoau") }
        }
    }
}
rootProject.name = "Sink"
include(":app")
