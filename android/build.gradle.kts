plugins {
    id("com.android.application") version "8.7.3" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
    // Firebase / FCM: put on the classpath here; applied in :app only when google-services.json is usable.
    id("com.google.gms.google-services") version "4.4.2" apply false
}
