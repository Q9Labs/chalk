package ai.q9labs.chalk.reactnative

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * Names the host app for Chalk's logs, and tells the SDK when the default network moves (Wi-Fi to
 * cellular, another interface, or a new address) so media restarts ICE at once.
 */
class ChalkHostAppModule(
  private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
  private val connectivity = reactContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
  private var listeners = 0
  private var callback: ConnectivityManager.NetworkCallback? = null

  override fun getName(): String = "ChalkHostAppModule"

  override fun getConstants(): Map<String, Any> {
    val constants = mutableMapOf<String, Any>("eventName" to EVENT_NAME, "hostAppId" to reactContext.packageName)
    appVersion()?.let { constants["appVersion"] = it }
    return constants
  }

  @ReactMethod
  fun addListener(eventName: String) {
    listeners += 1
    if (callback != null) return
    val next = PathCallback()
    try {
      connectivity.registerDefaultNetworkCallback(next)
      callback = next
    } catch (error: RuntimeException) {
      // Without ACCESS_NETWORK_STATE or past the callback limit, ICE's own recovery still runs.
    }
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    listeners = maxOf(0, listeners - count)
    if (listeners == 0) unregister()
  }

  override fun invalidate() {
    unregister()
    super.invalidate()
  }

  private fun unregister() {
    callback?.let { runCatching { connectivity.unregisterNetworkCallback(it) } }
    callback = null
  }

  private fun appVersion(): String? =
    try {
      @Suppress("DEPRECATION")
      reactContext.packageManager.getPackageInfo(reactContext.packageName, 0).versionName
    } catch (error: Exception) {
      null
    }

  /** The default network and its interface and addresses; the first one seen is the baseline. */
  private inner class PathCallback : ConnectivityManager.NetworkCallback() {
    private var last: String? = null

    override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
      val key = "$network|${properties.interfaceName}|${properties.linkAddresses.map { it.toString() }.sorted()}"
      val previous = last
      last = key
      if (previous == null || previous == key || !reactContext.hasActiveReactInstance()) return
      reactContext.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit(EVENT_NAME, null)
    }
  }

  companion object {
    private const val EVENT_NAME = "ChalkNetworkPathChanged"
  }
}
