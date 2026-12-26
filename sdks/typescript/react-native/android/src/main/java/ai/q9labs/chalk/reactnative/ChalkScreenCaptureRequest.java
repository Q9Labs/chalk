package ai.q9labs.chalk.reactnative;

import android.annotation.SuppressLint;
import android.content.Intent;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import android.os.Build;

final class ChalkScreenCaptureRequest {
  private ChalkScreenCaptureRequest() {}

  /**
   * Android's permission prompt for sharing the entire screen. From Android 14 the prompt also offers a single app by
   * default. That share sends no video while another app, or the call itself, is in front.
   */
  @SuppressLint("NewApi") // Lint does not follow a version passed as a parameter.
  static Intent entireScreen(MediaProjectionManager manager, int sdk) {
    if (sdk < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return manager.createScreenCaptureIntent();
    return manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay());
  }
}
