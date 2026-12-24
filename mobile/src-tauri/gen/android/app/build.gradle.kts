import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

// 코단스 정식 서명(2026-12-10): 저장소 밖 ~/.tauri/codhans-android.properties의 storeFile·storePassword·keyAlias·keyPassword.
// storeFile은 절대 경로 또는 그 파일 기준 상대 경로. 파일이 없으면 release도 시험 서명(debug)으로 만든다
val releaseKeyFile = File(System.getProperty("user.home"), ".tauri/codhans-android.properties")
val releaseKey = Properties().apply {
    if (releaseKeyFile.exists()) {
        releaseKeyFile.inputStream().use { load(it) }
    }
}
if (!releaseKeyFile.exists()) {
    logger.warn("경고: ${releaseKeyFile.path} 가 없어 release apk도 시험 서명(debug)으로 만듭니다. 공개용으로 올리지 마세요")
}

android {
    signingConfigs {
        if (releaseKeyFile.exists()) {
            create("release") {
                storeFile = releaseKeyFile.parentFile.resolve(releaseKey.getProperty("storeFile"))
                storePassword = releaseKey.getProperty("storePassword")
                keyAlias = releaseKey.getProperty("keyAlias")
                keyPassword = releaseKey.getProperty("keyPassword")
            }
        }
    }
    compileSdk = 37
    namespace = "kr.hansbridge.codhans"
    defaultConfig {
        applicationId = "kr.hansbridge.codhans"
        minSdk = 26
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    buildTypes {
        getByName("debug") {
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            signingConfig = signingConfigs.getByName(if (releaseKeyFile.exists()) "release" else "debug")
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    // 구글 드라이브 로그인 — 구글 동의 화면과 토큰 받기 (2026-12-23)
    implementation("com.google.android.gms:play-services-auth:21.6.0")
    // 스캔 PDF 글자 인식 — 한국어 모델이 앱에 들어 있어 인터넷 없이 돈다 (2026-12-24)
    implementation("com.google.mlkit:text-recognition-korean:16.0.1")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))
