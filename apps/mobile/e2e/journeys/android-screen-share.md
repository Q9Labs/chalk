# Android shares only the entire screen

Use an Android 14 or newer device with Chalk installed and a desktop browser
in the same live call. Keep the browser's call visible. Do not use a fixture
that replaces MediaProjection or signaling.

1. Open Clock on Android and start its stopwatch.
2. Return to the Chalk call and choose **Share screen**. Verify that
   **Entire screen** is selected in Android's prompt and that
   **A single app** cannot be chosen. Android 14 and newer may list it greyed
   out, with a note that the app disabled it.
3. Start sharing. On desktop, verify that the received video shows the Chalk
   call on Android, including the system bars.
4. Open Clock, then a second app, then return to Chalk. On desktop, verify that
   the video follows each switch and that the stopwatch digits advance. Save
   screenshots of both sides.
5. Stop sharing on Android. Verify that the desktop stops showing the screen.

The fourth step catches the regression: a single-app share kept its Android
sharing indicator while the viewer received no video after an app switch.
