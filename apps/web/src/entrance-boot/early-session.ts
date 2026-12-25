import { startEarlySession } from "../lib/session-request";
import { isStartPath } from "../lib/theme";

// Inlined at the top of the head, before the stylesheets: a script below them waits until they have loaded.
if (isStartPath(window.location.pathname)) startEarlySession();
document.currentScript?.remove();
