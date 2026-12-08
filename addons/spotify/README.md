# Spotify add-on for Winston

Shows what is playing on Spotify as a spinning record, with previous, play/pause
and next buttons. It runs on your PC and talks only to Spotify.

## What you need

- A Spotify account. **Spotify Premium** is needed for the play, pause and skip
  buttons; seeing what is playing works on a free account.
- Spotify open and playing on any device (phone, PC, speaker). Winston reads what
  your account is playing; it does not play music itself.

## Setting up

### 1. Install the add-on

In Winston, open **Settings → Add-ons**, find **Spotify** in the market and choose
**Install**, then switch it **on**.

### 2. Create a Spotify app

You only do this once, and it is free.

1. Go to the [Spotify developer dashboard](https://developer.spotify.com/dashboard)
   and sign in with your Spotify account.
2. Choose **Create app**. Give it any name and description (for example "Winston").
3. Under **Redirect URIs**, add exactly:

   ```
   http://127.0.0.1:7373/addons/spotify
   ```

   Use `127.0.0.1`, not `localhost`: Spotify does not accept `localhost`.
4. Under **Which API/SDKs are you planning to use?**, tick **Web API**.
5. Agree to the terms and **Save**.
6. Open the app's **Settings** and copy the **Client ID**. You do not need the
   client secret, and Winston never asks for it.

### 3. Tell Winston the Client ID

On **Settings**, find the Spotify add-on, paste the Client ID into its box and save.
Open the **Spotify** page from the menu.

### 4. Connect

1. Choose **Open Spotify and approve Winston** and click **Agree** on Spotify.
2. Spotify sends you back to a Winston page. Copy that page's **whole address** from
   the browser's address bar. It looks like
   `http://127.0.0.1:7373/addons/spotify?code=...&state=...`
3. Paste it into **Address you were sent back to** and choose **Connect**.

The record appears. You only connect once; Winston stays signed in until you choose
**Disconnect**.

## Using it

- The record spins while music plays and the tonearm rests on it.
- Use the buttons for previous, play/pause and next.
- Winston checks Spotify once a minute, so a track change made elsewhere can take up
  to two minutes to show, though the elapsed time keeps counting up in between.
  Pressing a button updates it straight away, and so does **Refresh**. For a player
  that reacts instantly, use the separate Spotify Turntable app.

## Choosing a playlist

Under the record, **Your playlists** lists your playlists (the first 50, including
ones you follow). Choose **Play** on one to start it. The one playing now is marked
**Playing**.

- It plays on the device Spotify is using. If none is active, Winston starts it on
  the first device Spotify lists, so Spotify must be open somewhere (phone, PC or
  speaker).
- Starting a playlist needs Spotify Premium, like the other buttons.
- **Updating from version 1.0.2 or earlier?** Choosing playlists needs one more
  permission. The page will say so: choose **Reconnect** (top right), approve again
  and paste the new address as before. Your Client ID is kept.

## If something goes wrong

| You see | What to do |
|---|---|
| "Not set up" | Add the Client ID in Settings (step 3). |
| "Invalid client" | The Client ID is wrong. Copy it again from the developer dashboard. |
| "INVALID_CLIENT: Invalid redirect URI" on Spotify | The redirect URI in your Spotify app must match step 2 exactly, including `127.0.0.1` and no trailing slash. |
| The page Spotify sends you back to does not load | Normal if Winston runs on a port other than 7373. The address in the bar still holds the code, so paste it as usual. |
| "That address has no code in it" | Paste the whole address, not just part of it. |
| "That address belongs to a different sign-in" | You used an older link. Use the link shown now, then paste the new address. The link is kept for ten minutes. |
| "Spotify only allows playback control on Premium accounts" | The buttons need Premium. Viewing still works. |
| "No Spotify device is available" | Open Spotify on a phone, PC or speaker, then try again. |
| "Winston needs Spotify's permission to see your playlists" | Choose **Reconnect** and approve again (see Choosing a playlist). |
| "Spotify no longer accepts the saved sign-in" | You removed Winston's access on Spotify. Connect again. |
| Nothing playing, though music is on | Spotify only reports a device that is active. Press play on the device once. Podcasts and adverts may not show. |

## Privacy

- The Client ID is stored by Winston with its other settings.
- The sign-in (a refresh token) is saved in `token.bin` in this add-on's folder,
  encrypted with Windows data protection, so only your Windows user can read it.
- Winston sends it only to Spotify. Album covers are loaded from Spotify's servers.
- To remove access completely, choose **Disconnect** on the Spotify page, and remove
  Winston from your [Spotify apps](https://www.spotify.com/account/apps/).
