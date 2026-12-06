# Dedicated Plex account: exact setup (instructions only; nothing has been done)

Purpose: a separate, non-owner identity for the gateway that can only see the libraries you choose. This limits what the token can SEE.
It does not make the token read-only; the gateway's fixed request templates prevent writes (see SECURITY.md).
Menu names vary between Plex versions; use the closest label and tell Claude if something differs.

## 0. Before you start
- Use an email address you control that is not your owner account.
- Do NOT add this account to your Plex Home. Make it a plain friend of the server.
- Never paste the password, an invite link or any token into chat, compose files or CasaOS environment fields.

## 1. Create the account (free is enough)
1. In a private/incognito window go to plex.tv and sign up with the dedicated email. Verify it. Username e.g. `availability-reader`.
2. Add no payment details. Sign out.

## 2. Share libraries from your OWNER account
1. Sign in to Plex Web as the owner. Account menu -> Account Settings -> **Manage Library Access** (some versions: Users & Sharing / Friends).
2. **Grant Library Access** -> enter the new account's email or username -> Continue.
3. Select **every movie and TV library** a Pulsarr request could end up in. Leave music/photo libraries out. Leave downloads/sync UNCHECKED.
4. If offered, decline adding the user to your Plex Home. Leave every restriction empty: no content-rating limit, no label include/exclude lists.
5. Send.

Why "unrestricted": Plex hides titles above a rating limit or matching label filters. The reader would see them as missing and report
"not on Plex" (a false negative). Library selection is the only limit we want.

## 3. Accept and verify as the new account
1. Private window -> sign in as the new account -> accept the invitation.
2. Open the server; confirm every shared library is visible with plausible item counts.
3. Back as owner: Manage Library Access -> the new user -> confirm Restrictions are empty. Sign out of the new account.

## 4. Expected side effect inside Pulsarr
Pulsarr syncs the watchlists of Plex friends, so this account will probably appear as a Pulsarr user with an empty watchlist. It creates
no requests. Do NOT enable "skip friend sync" to avoid it; that would stop syncing your real friends.

## 5. Obtaining the token (LATER, only after deployment approval)
1. Private window as the new account, open a movie in a shared library -> item menu -> Get Info -> View XML. The address bar of the new
   tab contains `X-Plex-Token=...`. Copy ONLY the value and paste it only at the gateway terminal prompt (README step 4). Then close the window.
2. Plex's own guide: support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/
3. UNVERIFIED whether this account token works directly against the server or a server-specific access token is needed. The first
   gateway `/sections` call in report-only mode tells us. A 401 means the other kind is needed.

## 6. Revoking everything
Owner: Manage Library Access -> remove the user. New account: sign out of all devices (or delete it). Delete the gateway's `plex_token` volume.

## Send back to Claude when done (all non-sensitive)
1. "Invite accepted; libraries visible when signed in as that account."
2. Library names, movies or TV, and any library deliberately not shared.
3. Rough item count per library.
4. Whether any library uses a legacy agent (if unknown, say so; the dry run reports it).
