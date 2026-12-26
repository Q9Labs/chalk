package ai.q9labs.chalk.reactnative;

import static org.junit.Assert.assertSame;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.mockStatic;
import static org.mockito.Mockito.when;

import android.content.Intent;
import android.media.projection.MediaProjectionConfig;
import android.media.projection.MediaProjectionManager;
import org.junit.Before;
import org.junit.Test;
import org.mockito.MockedStatic;

public final class ChalkScreenCaptureRequestTest {
  private final MediaProjectionManager manager = mock(MediaProjectionManager.class);
  private final MediaProjectionConfig entireScreen = mock(MediaProjectionConfig.class);
  private final Intent userChoicePrompt = mock(Intent.class);
  private final Intent entireScreenPrompt = mock(Intent.class);

  @Before public void answerPrompts() {
    when(manager.createScreenCaptureIntent()).thenReturn(userChoicePrompt);
    when(manager.createScreenCaptureIntent(entireScreen)).thenReturn(entireScreenPrompt);
  }

  @Test public void android14AndNewerOfferOnlyTheEntireScreen() {
    try (MockedStatic<MediaProjectionConfig> config = mockStatic(MediaProjectionConfig.class)) {
      config.when(MediaProjectionConfig::createConfigForDefaultDisplay).thenReturn(entireScreen);
      assertSame(entireScreenPrompt, ChalkScreenCaptureRequest.entireScreen(manager, 34));
      assertSame(entireScreenPrompt, ChalkScreenCaptureRequest.entireScreen(manager, 36));
    }
  }

  @Test public void android13AndOlderKeepTheirOnlyPrompt() {
    assertSame(userChoicePrompt, ChalkScreenCaptureRequest.entireScreen(manager, 33));
    assertSame(userChoicePrompt, ChalkScreenCaptureRequest.entireScreen(manager, 24));
  }
}
