# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live, and any message they send waits for your approval before running.

## Prerequisites and sharing

Guest links are a beta. Turn on **Settings → Labs → Guest links** for the machine that runs the
thread. A regular guest link uses the machine's T3 Connect address. The machine must stay online
while the guest uses it.

When you connect over Noise without a configured guest page or direct guest address, you can
choose **Create HTTPS link** to use the host's built-in page through the active T3 Connect or
personal relay tunnel. Check the hostname before confirming. Your own connection stays encrypted
end to end, but the tunnel provider can read the guest's conversation. If the active hostname
changes, create a new link. Hosts that require Noise do not offer this option.

For encrypted links, serve the fork's web client from an HTTPS origin you control and set
`T3CODE_NOISE_GUEST_APP_ORIGIN` on the host to that origin. Restart the host. The guest opens
the fork's `/guest` page, which connects to the host through its active T3 Connect tunnel. To
use another publicly reachable HTTPS endpoint that forwards WebSocket upgrades, set
`T3CODE_NOISE_GUEST_RELAY_ORIGIN`. The app and relay must have different origins. Send the
entire generated link privately, including the fragment containing the host key and invitation.
The trusted page redeems it over Noise and keeps its thread-scoped session in that browser tab.
These links also work with `T3CODE_NOISE_ONLY=true`.

On a host that accepts regular HTTPS guest sessions, you can instead set
`T3CODE_NOISE_GUEST_ORIGIN` to a private HTTPS origin serving the host directly, for example
`https://workstation.example.ts.net`. The guest must trust its certificate and reach it over
your LAN or tailnet.

While the setting is off, every guest link on that machine stops working; links that have not
expired work again when you turn it back on.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Send the copied link to one person (works in one browser and expires after 24 hours).
3. Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.

Choose **Stop sharing** in the thread anytime to revoke immediately. To see every thread a machine shares, open **Settings → Sharing & access** and pick the machine (on mobile: **Settings → Environments**, then the machine). **Shared threads** lists each link that has not expired, used or not, with its own **Stop sharing**. Archiving the thread, generating a new link, or unlinking T3 Connect also ends the link.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
