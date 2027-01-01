plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The build  server passes an ever-increasing number so every release counts as newer than the last.
val netchatVersionCode = (System.getenv("NETCHAT_VERSION_CODE") ?: "1").toIntOrNull() ?: 1

android {
    namespace = "netvera.com.netchat"
    compileSdk = 35

    defaultConfig {
        applicationId = "netvera.com.netchat"
        minSdk = 23
        targetSdk = 34
        versionCode = netchatVersionCode
        versionName = "1.0.$netchatVersionCode"
        // Test copies set netchatUpdateRepo in gradle.properties; the real app uses the default.
        resValue("string", "update_repo", (project.findProperty("netchatUpdateRepo") as String?) ?: "Netvera001/NetChat-")
    }

    signingConfigs {
        create("release") {
            val ks = System.getenv("ANDROID_KEYSTORE_FILE")
            if (!ks.isNullOrBlank()) {
                storeFile = file(ks)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        // IMPORTANT: no applicationIdSuffix here. A ".debug" package is not in google-services.json, which silently
        // switched push notifications OFF in every build made without signing secrets. Debug and release now share
        // the package netvera.com.netchat, so notifications work in both.
        debug { versionNameSuffix = "-debug" }
        release {
            isMinifyEnabled = false
            // Release builds must use the same private keystore for every update.
            if (!System.getenv("ANDROID_KEYSTORE_FILE").isNullOrBlank()) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }
    lint {
        checkReleaseBuilds = false
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}


dependencies {
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.core:core:1.13.1") // FileProvider

    // Firebase Cloud Messaging only (no other Firebase products). The BoM keeps versions compatible.
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging")
}

// ---- Firebase Cloud Messaging: apply the Google Services plugin only when it can succeed ----
// The plugin fails the whole build if google-services.json has no client for the package being built
// (debug and release both use netvera.com.netchat).
// So it is applied only when android/app/google-services.json contains every package this build needs.
// Otherwise the app still builds and runs normally, with push notifications switched off in that build.
val ncRequestedTasks = gradle.startParameter.taskNames.joinToString(" ").lowercase()
val ncNeededPackages = listOf("netvera.com.netchat")   // debug and release share one package (see buildTypes)
val ncServicesFile = file("google-services.json")
val ncServicesText = if (ncServicesFile.exists()) ncServicesFile.readText() else ""
val ncMissingPackages = ncNeededPackages.filter {
    !Regex("\"package_name\"\\s*:\\s*\"" + Regex.escape(it) + "\"").containsMatchIn(ncServicesText)
}
if (ncMissingPackages.isEmpty()) {
    apply(plugin = "com.google.gms.google-services")
} else {
    logger.warn(
        "NetChat: google-services.json has no client for " + ncMissingPackages.joinToString() +
            " - push notifications are DISABLED in this build. See README-PUSH-NOTIFICATIONS.md."
    )
}
