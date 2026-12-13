package ai.q9labs.chalk.reactnative

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class ChalkAndroidConnectionServicePackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
    return listOf(
      ChalkAndroidConnectionServiceModule(reactContext),
      ChalkAudioRouteModule(reactContext),
      ChalkHostAppModule(reactContext),
      ChalkCallServiceModule(reactContext),
      ChalkAnnotationFramesModule(reactContext),
      ChalkAnnotationOverlayModule(reactContext),
      ChalkScreenCaptureModule(reactContext),
    )
  }

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
    return listOf(ChalkAnnotationVideoViewManager())
  }
}
