plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// The build server passes an ever-increasing number so every release counts as newer than the last.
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
        debug { applicationIdSuffix = ".debug"; versionNameSuffix = "-debug" }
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
}
