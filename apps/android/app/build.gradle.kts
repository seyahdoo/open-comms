plugins {
    id("com.android.application")
}

android {
    namespace = "com.seyahdoo.opencomms"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.seyahdoo.opencomms"
        minSdk = 29
        targetSdk = 36
        // Phones only install a newer number over an older one.
        versionCode = System.getenv("BUILD_NUMBER")?.toInt() ?: 1
        versionName = "1.$versionCode"
        val server = providers.gradleProperty("serverUrl").get().trimEnd('/')
        buildConfigField("String", "SERVER_URL", "\"$server\"")
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        create("own") {
            // Without a key of our own, the build uses the one for testing that Gradle makes up.
            // Phones then refuse to update an app that was built on another machine.
            System.getenv("ANDROID_KEYSTORE_FILE")?.takeIf { file(it).length() > 0 }?.let {
                storeFile = file(it)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = "open-comms"
                keyPassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            val own = signingConfigs.getByName("own")
            signingConfig = if (own.storeFile != null) own else signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        warningsAsErrors = false
        abortOnError = true
        checkReleaseBuilds = false
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.11.0")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.webkit:webkit:1.14.0")
    // Receives Web Push through the Google services of the phone, like Chrome does. Neither the
    // app nor the server needs an account at Google for that.
    implementation("org.unifiedpush.android:connector:3.3.6")
    implementation("org.unifiedpush.android:embedded-fcm-distributor:3.1.0")
}
