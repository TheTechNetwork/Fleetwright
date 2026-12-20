plugins {
  // AGP 9 has built-in Kotlin support — it registers the `kotlin` extension
  // itself, so applying org.jetbrains.kotlin.android on top of it fails with
  // "Cannot add extension with name 'kotlin'". The Compose plugin is still
  // applied separately; it is a compiler plugin rather than language support.
  id("com.android.application")
  id("org.jetbrains.kotlin.plugin.compose")
}

// NO SENTRY GRADLE PLUGIN, and that is a decision rather than an omission.
//
// It was added and then removed the same afternoon: it failed the build with
//
//     Failed to apply plugin 'io.sentry.android.gradle'
//     > Extension of type 'AppExtension' does not exist
//
// `AppExtension` is AGP's old entry point, which AGP 9 removed — the same
// version bump the comment above is about. A newer plugin may well handle it.
//
// What settled it is that the plugin's only job here would be uploading the
// ProGuard mapping so a release stack trace is readable, and THAT NEEDS AN AUTH
// TOKEN THIS REPOSITORY DOES NOT HAVE. So as things stand it would buy nothing
// and could only break the build. When somebody adds the token, add the plugin
// back at a version that supports AGP 9 and check it on a real build.
//
// Until then a release crash reports with an obfuscated stack. That is worse
// than a readable one and much better than no report.

// Firebase, only when there is a config to read.
//
// The Google Services plugin FAILS THE BUILD when google-services.json is
// absent, which would mean a fork, a fresh clone or anybody without a Firebase
// project could not build the app at all. Conditional application keeps the
// repository buildable by people who are not us, and push simply does nothing
// for them — which is the honest outcome rather than a broken build.
if (file("google-services.json").exists()) {
  apply(plugin = "com.google.gms.google-services")
}

// THE GOOGLE WEB CLIENT ID, READ HERE RATHER THAN LOOKED UP AT RUNTIME.
//
// SignIn.kt used to find it with
//
//     resources.getIdentifier("default_web_client_id", "string", context.packageName)
//
// which is the line every tutorial has, and which was broken on BOTH build
// types here for two unrelated reasons:
//
//   RELEASE — isShrinkResources below. Nothing references that string
//   statically, so the resource shrinker stripped it. Measured in the shipped
//   beta APK: google_api_key, gcm_defaultSenderId, project_id and google_app_id
//   are all in resources.arsc because the Firebase SDK names them in code, and
//   default_web_client_id is absent. This is the one that reached people.
//
//   DEBUG — applicationIdSuffix. Resources are compiled under `namespace`; the
//   debug applicationId is namespace + ".debug"; getIdentifier asked a package
//   with no resources and got 0.
//
// Reading the value here makes it a compile-time constant, immune to both:
// there is no resource to strip and no package to resolve.
//
// Reading it here removes the lookup. It is the same value the coordinator
// verifies as the token's `aud` (FLEETWRIGHT_AUTH_AUDIENCES), so the two halves
// of sign-in come from one file.
val googleWebClientId: String? = run {
  val f = file("google-services.json")
  if (!f.exists()) return@run null
  // Star projections, not List<Map<String, Any>>: generics are erased, so a
  // cast to the latter is unchecked and a malformed file would surface later,
  // wherever the wrong element was first touched. filterIsInstance checks each
  // element here instead, and anything that is not a map simply drops out —
  // the same null client id a missing file produces.
  val json = groovy.json.JsonSlurper().parse(f) as Map<*, *>
  val clients = (json["client"] as? List<*>).orEmpty()
  clients.asSequence()
    .filterIsInstance<Map<*, *>>()
    .flatMap { (it["oauth_client"] as? List<*>).orEmpty().asSequence().filterIsInstance<Map<*, *>>() }
    // client_type 3 is the WEB client. The type 1 entries beside it are the
    // Android clients, which authorise the request and are not what the token
    // is issued for — handing one of those to setServerClientId produces a
    // token the coordinator refuses, with a message about audiences.
    .firstOrNull { (it["client_type"] as? Number)?.toInt() == 3 }
    ?.get("client_id") as? String
}

android {
  namespace = "network.thetech.fleetwright"
  // 37.1, AND SAID AS A MINOR LEVEL. Compose 1.13 refuses to be compiled
  // against less ("requires libraries and applications that depend on it to
  // compile against version 37.1 or later"), which is how the androidx update
  // stopped building: `compileSdk = 37` is 37.0. The platform every builder
  // installs was already `android-37.1` (android.yml, codeql.yml), so this is
  // the number catching up with the SDK and not a new SDK.
  //
  // What the app is compiled against, and nothing about what it runs on or
  // opts into: `targetSdk` and `minSdk` below are unchanged.
  compileSdk {
    version = release(37) {
      minorApiLevel = 1
    }
  }

  defaultConfig {
    applicationId = "network.thetech.fleetwright"
    // null, not "", when there is no google-services.json — a fork building
    // without Firebase gets a clear refusal at the button rather than a
    // sign-in attempt with an empty client id.
    buildConfigField("String", "GOOGLE_WEB_CLIENT_ID", googleWebClientId?.let { "\"$it\"" } ?: "null")
    // One version back, deliberately. This is a first build with no installed
    // base to keep working, and every API level supported below this is a
    // compatibility path somebody has to reason about forever. The cost is
    // real and worth stating: it excludes most phones in the field today.
    // LOWERED FROM 36 (Android 16) TO 30 (Android 11), which is roughly the
    // difference between "phones sold this year" and "phones people have".
    //
    // The old comment conceded the cost — "it excludes most phones in the
    // field today" — and that was accepted once, on the grounds that every API
    // level below is a compatibility path somebody reasons about forever. A
    // beta tester could not install the app on their own phone and said so;
    // the reasoning had never been re-examined against an actual user.
    //
    // NOTHING HERE NEEDED 36. Compose is 21+, Credential Manager 23+, Firebase
    // Messaging 21+. The floor was conservatism rather than a requirement.
    //
    // And it is now ENFORCED rather than assumed: `NewApi` is an error below,
    // so a call that needs more than minSdk fails the build instead of
    // crashing on somebody's phone. That check is the reason this is safe to
    // change without a drawer full of test devices.
    minSdk = 30
    targetSdk = 37
    // Play refuses a versionCode it has already seen, so a constant allows
    // exactly one upload ever — the same trap as CURRENT_PROJECT_VERSION on
    // iOS. The CI run number only increases and is already past 99, so it
    // stays ahead of anything uploaded by hand while this was 1.
    versionCode = providers.environmentVariable("ANDROID_VERSION_CODE").orNull?.toInt() ?: 1
    versionName = "0.4.17"
  }

  // Only declared when the environment actually has a keystore. A signingConfig
  // pointing at a file that is not there fails the whole configuration phase,
  // which would break the debug build too — and the debug build is the one
  // every contributor runs.
  //
  // providers.environmentVariable rather than System.getenv, because the
  // configuration cache has to know which variables the configuration phase
  // read in order to know when to throw the cache away. A bare System.getenv
  // is an untracked read: Gradle reports it as a problem and, worse, would
  // happily reuse a cached configuration carrying the previous versionCode or
  // the previous keystore.
  val env = { name: String -> providers.environmentVariable(name).orNull }
  val keystoreFile = env("ANDROID_KEYSTORE_FILE")
  if (!keystoreFile.isNullOrBlank()) {
    signingConfigs {
      create("release") {
        storeFile = file(keystoreFile)
        storePassword = env("ANDROID_KEYSTORE_PASSWORD")
        keyAlias = env("ANDROID_KEY_ALIAS")
        keyPassword = env("ANDROID_KEY_PASSWORD")
      }
    }
  }

  buildTypes {
    getByName("debug") {
      isMinifyEnabled = false
      // So a debug build can sit next to a release one on the same phone.
      applicationIdSuffix = ".debug"
    }
    getByName("release") {
      // R8, on. The comment here used to say this was left off because Compose
      // needs keep rules arrived at by testing what breaks — which is true of
      // apps that use reflection, and this one does not: no Gson or Moshi, no
      // dependency injection, no class names built from strings. Compose and
      // AndroidX ship their own consumer rules.
      //
      // Play was explicit about the cost of leaving it off: "No R8 metadata
      // included. Use R8 to get the best performance", an optimisation score of
      // Low, and an unshrunk bundle.
      isMinifyEnabled = true
      // AND SEE res/raw/keep.xml, which is the other half of the comment forty
      // lines above about default_web_client_id. The shrinker removes any
      // resource nothing statically references, the Google Services plugin's
      // output is referenced only by name through getIdentifier, and a missing
      // `google_app_id` is not a missing string — it is `FirebaseApp` never
      // initialising and every call into it throwing.
      isShrinkResources = true
      proguardFiles(
        // -optimize, not the plain one. The default android.txt disables the
        // optimisation passes for historical reasons that stopped applying
        // several R8 versions ago.
        getDefaultProguardFile("proguard-android-optimize.txt"),
        "proguard-rules.pro",
      )
      if (!keystoreFile.isNullOrBlank()) {
        signingConfig = signingConfigs.getByName("release")
      }
    }
  }

  lint {
    // THE ONLY THING MAKING minSdk = 30 SAFE. Without it, an API introduced
    // after 30 compiles happily and throws NoSuchMethodError on a real phone —
    // which is the failure mode nobody here would ever see, because nobody
    // here is running Android 11.
    //
    // An error rather than a warning: a warning about a crash is a crash.
    error += "NewApi"
    abortOnError = true
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_21
    targetCompatibility = JavaVersion.VERSION_21
  }
  // THE SHARED PARITY TABLE, on the unit-test classpath.
  //
  // It lives at the repository root in test/fixtures/, not under apps/, because
  // it is one file read by both phones and by the Node suite — putting it under
  // either app would make it look like that app's.
  //
  // Pointed at directly rather than copied into build/. A Copy task would need
  // its output wired into whichever `process*UnitTestJavaRes` task is current,
  // and a wiring that silently stops running leaves the tests reading nothing
  // and passing. A source directory cannot fail that way.
  //
  // The directory is `test/fixtures` and not `test/fixtures/parity`, so the
  // resource is named `parity/reassurance.json` — the prefix says where it came
  // from, and a second table lands beside it rather than at the classpath root.
  //
  // `directories` takes path strings and is the replacement AGP 9 names in
  // deprecating srcDir. Resolved through rootProject.file first so what lands
  // in the set is absolute — a bare relative string would leave the resolution
  // rules to AGP, and this path has to climb out of the project entirely.
  sourceSets {
    getByName("test") {
      resources.directories.add(rootProject.file("../../test/fixtures").path)
    }
  }

  // The merged resources and manifest on the unit-test classpath, which is
  // what Robolectric reads to start the app's own activity and theme.
  testOptions {
    unitTests {
      isIncludeAndroidResources = true
    }
  }

  buildFeatures {
    compose = true
    // For GOOGLE_WEB_CLIENT_ID above. Off by default since AGP 8.
    buildConfig = true
  }

  // ONE COPY OF BOUNCYCASTLE'S LICENCE. From 1.86 each of bcprov, bcpkix and
  // bcutil carries META-INF/LICENSE.md, the same text in all three, and two
  // files at one path stop mergeDebugJavaResource. pickFirst rather than
  // exclude: the licence asks to travel with the code, so one copy stays in
  // the app. The other paths the three share (their signature files and
  // manifests) were already shared in 1.84 and AGP drops those by default.
  packaging {
    resources {
      pickFirsts += "META-INF/LICENSE.md"
    }
  }
  // No composeOptions block: the Compose compiler comes from the Kotlin plugin
  // above, at the Kotlin version, so there is nothing to keep in step.
}

// AGP 9 removed android.kotlinOptions. jvmTarget lives here now, and has to
// agree with compileOptions above or the two toolchains disagree about what
// they are producing.
kotlin {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_21)
  }
}

dependencies {
  // THE UNIT TESTS. Plain JVM, no emulator: `./gradlew testDebugUnitTest`.
  testImplementation("junit:junit:4.13.2")

  // THE REAL org.json, AND THIS LINE IS LOAD-BEARING.
  //
  // android.jar on the unit-test classpath is a STUB: every method throws "not
  // mocked", and the usual cure — testOptions.unitTests.isReturnDefaultValues —
  // makes them return null and 0 instead. Either way a test parsing the shared
  // parity table would be reading an empty document and passing on it, which is
  // worse than not having the test at all.
  //
  // A real implementation on the TEST classpath shadows the stub, so the table
  // is actually parsed. The app itself keeps using the platform's.
  testImplementation("org.json:json:20240303")

  // THE SCREENS THEMSELVES, ON THE JVM: Robolectric runs the real Android
  // framework under `testDebugUnitTest`, and Compose's test rule drives what
  // a person sees, as TalkBack sees it (the semantics tree), at a font scale
  // and in a theme. There is no emulator here or in the `debug` job, and the
  // R4 pages (allowing a site from the phone) had only string tests until
  // these. EgressAllowScreenTest says what each one proves.
  //
  // Robolectric's native graphics (the test's @GraphicsMode) is what makes a
  // measurement mean anything: text is laid out with real fonts, so a name
  // that does not fit is a name that does not fit. The Android it runs is
  // fetched from Maven Central on first use, like any other dependency.
  testImplementation("org.robolectric:robolectric:4.18.1")
  testImplementation(platform("androidx.compose:compose-bom:2026.12.00"))
  testImplementation("androidx.compose.ui:ui-test-junit4")
  // ActivityScenario, for launching MainActivity as a tapped notification does.
  testImplementation("androidx.test:core:1.7.0")
  // The empty activity the Compose rule hosts a screen in, in the DEBUG
  // manifest only: a release build has no such activity.
  debugImplementation("androidx.compose.ui:ui-test-manifest")
  implementation("androidx.core:core-ktx:1.20.0")
  implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.1")
  implementation("androidx.activity:activity-compose:1.13.0")
  implementation(platform("androidx.compose:compose-bom:2026.12.00"))
  implementation("androidx.compose.ui:ui")
  implementation("androidx.compose.material3:material3")

  // Error reporting. Pinned like everything else here — a range is a build that
  // changes without a commit. The version is the one Maven Central actually
  // publishes; the first attempt at this line invented a number.
  implementation("io.sentry:sentry-android:8.68.0")

  // Firebase Cloud Messaging. The BOM pins every Firebase artifact to one
  // release train, which is the only way a set of libraries that ship
  // separately stay compatible.
  implementation(platform("com.google.firebase:firebase-bom:35.3.0"))
  implementation("com.google.firebase:firebase-messaging")
  // Declared even though firebase-messaging pulls it in transitively. The app
  // calls FirebaseInstallations directly now that the FID is the push address,
  // and a direct call on a transitive dependency breaks the day the library
  // that happened to carry it stops.
  implementation("com.google.firebase:firebase-installations")

  // Firebase drags in androidx.fragment 1.1.0 transitively, and lint fails a
  // RELEASE build on it: registerForActivityResult needs 1.3.0 or newer, and
  // below that the callback can be lost when the activity is recreated —
  // which for this app means the notification permission prompt silently
  // never answering.
  //
  // A constraint rather than a dependency: this app uses no fragments at all,
  // so it should raise the floor for whoever does pull it in rather than
  // claiming to depend on it.
  constraints {
    implementation("androidx.fragment:fragment:1.9.1") {
      because("Firebase brings 1.1.0; registerForActivityResult requires >= 1.3.0")
    }
  }
  implementation("androidx.compose.material:material-icons-core")

  // Signing in. The system account picker, not a screen this app draws — there
  // is no password here to phish, and the ID token it returns is verified at
  // the coordinator against Google's published keys.
  //
  // All three are Google-maintained and stable: androidx.credentials is the
  // platform API that replaced GoogleSignInClient, credentials-play-services-auth
  // is the Play Services provider behind it, and googleid is the small shim that
  // turns a returned credential into a typed ID token. They are pinned rather
  // than floated for the same reason `jose` is on the server — see
  // docs/dependencies.md.
  implementation("androidx.credentials:credentials:1.6.0")
  implementation("androidx.credentials:credentials-play-services-auth:1.6.0")
  implementation("com.google.android.libraries.identity.googleid:googleid:1.2.1")
  implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")

  // Custom Tabs: the provider's authorization page, opened inside the app and
  // closing itself when it redirects back. See WebAuth.kt for why this is a
  // real browser rather than a WebView. Pinned, like everything else here.
  implementation("androidx.browser:browser:1.10.0")

  // A WEB VIEW'S PROXY, for one screen: a page through one of your machines
  // (BrowsePage.kt, docs/browse.md). Android's WebView has no proxy setting
  // of its own; ProxyController is the only way to point it at one, and it
  // lives here. Pinned, like everything else here. docs/dependencies.md.
  implementation("androidx.webkit:webkit:1.18.0")

  // A WEBSOCKET, for one thing: a relay through this phone to a pool no
  // machine in the fleet can reach (XoRelay.kt). HttpURLConnection, which
  // every other request here uses, has no WebSocket, and OkHttp is the client
  // Android's own HTTP stack grew out of. Pinned, like everything else here.
  implementation("com.squareup.okhttp3:okhttp:5.5.1")

  // SSH, for one thing: setting up a Proxmox VE node from this phone, as root,
  // with the password going from the phone to the node and nowhere else
  // (ProxmoxSsh.kt, docs/proxmox.md "From the phone"). sshj is the JVM's
  // long-standing SSH client, on the full BouncyCastle (Android's own "BC" is
  // cut down, and ProxmoxSsh puts this one in its place). Pinned, like
  // everything else here.
  //
  // ALL THREE BOUNCYCASTLE JARS, AT ONE VERSION. sshj asks for bcprov and
  // bcpkix, and bcpkix brings bcutil, all at the release sshj was built
  // against. BouncyCastle moves classes between those jars from one release
  // to the next, so bcprov at one version beside bcutil at another holds the
  // same class twice and checkDebugDuplicateClasses stops the build: that is
  // what bcprov 1.86 beside sshj's bcutil 1.84 did (#1563). Naming all three
  // here makes Gradle resolve every one to this version, and Renovate moves
  // them as one group ("bouncycastle" in renovate.json).
  implementation("com.hierynomus:sshj:0.50.0")
  implementation("org.bouncycastle:bcprov-jdk18on:1.87")
  implementation("org.bouncycastle:bcpkix-jdk18on:1.87")
  implementation("org.bouncycastle:bcutil-jdk18on:1.87")

  // FIREBASE CLOUD MESSAGING IS ABOVE NOW, and this said the opposite until
  // somebody went looking for why an app with no google-services.json crashes
  // at sign-in: "deliberately NOT here yet ... adding it now would mean nobody
  // can build the app until Firebase exists". It has been here since the round
  // that added the BOM, and what kept the build working for a fork without
  // Firebase is the conditional plugin at the top of this file, not the absence
  // of the dependency.
  //
  // Left as a sentence rather than deleted, because the wrong half of it is the
  // reason MainActivity.registerForPush now checks: a comment saying Firebase
  // cannot be here is a comment that makes "then the SDK is always initialised"
  // look safe to assume.
}
