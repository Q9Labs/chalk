/** An API key expiry a month from now. The API refuses one in the past, so a fixed date breaks these tests the day it passes. */
export function keyExpiry() {
  return new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
}
