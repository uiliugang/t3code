# Mobile notifications

Get Android push alerts and follow agent activity on mobile when agents finish, fail, or need your approval or input.

## Prerequisites

For notifications from a fork host, publish the environment in T3 Connect. With a relay that
supports encrypted activity wakes, [approve the Android phone for Noise](./remote-access.md#use-an-end-to-end-encrypted-connection).
A push wakes the phone to fetch activity through its encrypted connection; the host must be
reachable for details to appear. Private relays only use this delivery mode.

The official relay can also deliver compatibility notifications when it does not support activity
wakes. This shares activity metadata without end-to-end encryption, not chat messages or files.
See [notification data sharing](./telemetry.md#agent-activity-for-mobile-notifications).
Android must have a native app build that supports compatibility notifications; an OTA update alone
cannot add the native receiver.

- Sign in to **T3 Connect** on both your phone and host machine (direct/Tailscale connections alone do not deliver background push notifications).
- Enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Notes

- Alerts for a thread are muted while you are viewing that thread in the mobile app.
- While you use T3 Code on a computer, a finished turn waits up to two minutes before your phone alerts. Reading the thread on any device first skips the alert. Approvals, questions and failures always alert right away. To alert for finished turns right away too, turn off **Hold phone alerts while you're at your computer** in **Settings → General → Notifications** on a computer or **Settings → Notifications** on mobile. It applies to every connected environment that publishes activity, and appears after you reconnect to one that just started publishing.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
