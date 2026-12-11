package ai.q9labs.chalk.testlab

import android.provider.Settings
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// Firebase Test Lab, which runs Google Play's pre-launch reports, sets this system setting on its devices.
// https://firebase.google.com/docs/test-lab/android/android-studio#modify_instrumented_test_behavior_for
class TestLabModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("ChalkTestLab")

    Function("isTestLab") {
      val resolver = appContext.reactContext?.contentResolver ?: return@Function false
      Settings.System.getString(resolver, "firebase.test.lab") == "true"
    }
  }
}
