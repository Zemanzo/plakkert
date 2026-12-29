# How encryption works

- Every user has a key pair, of X-Wing: ML-KEM-768 and X25519 together, so it holds as long as
  either does, also against quantum computers (see below). The private key is encrypted with a key
  derived from the password (PBKDF2, 600k iterations, random salt) before it is sent to the server.
- The password itself is never sent to the server. Instead, the client derives a separate auth key
  from it (PBKDF2 with the username as salt), which the server uses as the account password.
- Changing the password encrypts the same private key with the new password, so the key pair, and
  with it every note and share, stays as it is. The server only accepts it with the current auth
  key, and replaces the auth key and the encrypted private key together, so they can't get out of
  step and lock the user out. That's the only way to change them: Better Auth's update-user is
  turned off, so a stolen session alone can't replace a user's keys or username.
- A forgotten password can only be replaced with the recovery key, which the user is shown when
  they make their account, or later in the settings. It's 256 random bits (160 for recovery keys
  made before December 2026, which still work), never sent to the server. The browser derives two keys from it with HKDF: one encrypts a second copy of the private
  key, and the other is an auth key, of which the server keeps a SHA-256 hash. Being random and
  long, it can't be guessed from that hash, unlike a password. Making a recovery key needs the
  current password's auth key, so a stolen session can't add one of its own. To set a new
  password, the browser proves it has the recovery key with its auth key, gets the encrypted copy,
  decrypts it, checks it belongs to the public key, and sends the private key encrypted with the
  new password, with a new recovery key that replaces the old one. Every session ends. As with a
  password change, the key pair stays, so notes and shares do too. Without the password and the
  recovery key, the notes are lost: nobody else can decrypt them.
- Deleting an account needs the current password's auth key too, so a stolen session can't do it.
  The server deletes the user's row and everything that belongs to it, including the encrypted
  private key, the recovery key's copy of it, and the user's notes with every sealed copy of their
  keys, so also for the people they were shared with. Notes others shared with the user stay, and
  as when sharing stops, their keys aren't changed. Then the app clears the private key and the
  user's notes from the device. The server can't reach other devices: people's apps remove the
  notes on their next sync, and the user's own other devices keep their copies, which the password
  can still unlock offline, until the site's data is cleared there.
- Two-factor authentication, when a user turns it on, guards logging in rather than the encryption:
  without a code from their authenticator app (or a backup code), knowing the password isn't
  enough to get a session, and with it the encrypted private key and the notes from the server.
  The server keeps the app's secret and the backup codes encrypted with `BETTER_AUTH_SECRET`, and
  limits wrong codes per login and per account. A device that has been used before can still be
  unlocked offline with the password alone, as it has the encrypted private key already, and
  setting a new password with the recovery key still needs the code to log in afterward.
- Backups are the database's rows as they are, so the server can't read them either. They do hold
  the private key, encrypted with the password, as the server does. Restoring only takes a backup
  with the account's own public key, or the X25519 one it had before X-Wing, as everything in it is
  encrypted for that key. Notes whose key was rotated since are only restored if the stored key
  ring can still decrypt them, and come back marked to be rotated again. A new account
  made from a backup gets the backup's key pair: the browser decrypts the private key with the
  password first, checks it belongs to the public key, and encrypts it again for the new account.
  Notes are shared again only with people who still have the key they were shared with.
- Every note has its own key, which is sealed with the owner's public key. Note contents are
  encrypted with that note key (XSalsa20-Poly1305), so the server only ever stores ciphertext.
  What's sealed is a key ring: the note's current key, followed by up to seven earlier ones, so
  that what was encrypted before the key was rotated can still be decrypted. Everything new is
  encrypted with the current key. The server counts how often a note's key was rotated, and
  refuses writes from an app that has an earlier key, which then takes the new key ring and sends
  its change again. An app from before key rotation, which doesn't say which key it used, gets an
  error to update instead. The server also knows which key everyone's tags and the note's history
  are encrypted with, and holds off a rotation that would drop a key from the ring while something
  still needs it.
- Tags are encrypted with the note key as well, and stored per user. Archiving and trashing a note
  are special tags, so the server can't tell either, and so are a note's place in the user's order
  and whether it's hidden, with its message. Because of that, the server can't empty the
  trash itself: the app deletes notes that have been in the trash for 30 days, once it has synced,
  so a note that was restored on another device isn't deleted by mistake.
- Settings that sync across devices, such as the order of your tags, are sealed with your own
  public key, so only you can read them.
- Note history keeps earlier versions encrypted with the note key, like the notes. So while it's
  on, the server keeps ciphertext it would otherwise have overwritten: text removed from a note
  stays in its history until it expires, or history is turned off. Which versions to keep is
  decided by their times and sizes, which the server sees anyway, so it can thin them out without
  reading them. Whether a user keeps history is stored as is, so the server knows which notes to
  keep versions of.
- Searching happens in the browser, on the decrypted notes, so it also works offline.
- Sharing a note seals its key ring with the recipient's public key, so the server never sees it.
  The recipient's public key is fetched from the server and not verified, so this relies on the
  server handing out the right key. Stopping sharing does not change the note key, so someone who
  had access could still decrypt the note if they got hold of its ciphertext later.
- MCP is the exception to end-to-end encryption, while it's on: see [MCP](mcp.md).

## Against quantum computers

A quantum computer large enough could one day break X25519, which sealed note keys before X-Wing,
and decrypt what someone recorded now. That's why the app seals with X-Wing, a hybrid of ML-KEM-768
and X25519 (`crypto_kem_xwing` in libsodium). A sealed box is the X-Wing ciphertext, followed by the
message encrypted with XSalsa20-Poly1305 under a key derived from the shared secret with BLAKE2b.
Note contents, the private key encrypted with the password, and the recovery key's copy use
symmetric encryption with 256-bit keys, which quantum computers don't break.

Keys and sealed boxes from before X-Wing are told apart by their length and a leading version
byte, so the server can tell what was sealed how, without being able to open any of it.

Accounts from before X-Wing are upgraded by the app:

- When the user logs in, while the password is at hand, the app makes an X-Wing key pair, which
  keeps the X25519 private key to open what's still sealed for it. In one request, the server
  takes the new public key (keeping the X25519 one), the new private key encrypted with the
  password, and, if the user has a recovery key, a new one: the old one only unlocks the old
  private key. The user is shown the new recovery key until they say they saved it, also after a
  reload. If the response to the upgrade gets lost, the app asks the server whether it went
  through, or settles that at the next login. Setting a new password with the recovery key
  upgrades the account the same way. The upgrade only goes through if the password is still the
  one it was encrypted with.
- Whatever a device encrypts or wraps its private key for afterward (a new password, a recovery
  key, an MCP app) says which public key that private key belongs to, and the server refuses it if
  that isn't the account's anymore. Otherwise a device that still had the private key from before
  another device upgraded the account could replace the new private key with the old one.
- The upgrade ends the account's other sessions: those devices have the old private key, which
  can't open what's sealed with the new one, so they log in again. MCP apps are disconnected for the
  same reason, and have to be connected again.
- After that, the app works through what's left in the background, a part at a time, whenever it
  has synced. It seals note keys that are sealed with X25519 again with X-Wing. It rotates the key
  of every note of the user's whose key was ever sealed with X25519: a new key in front of the
  ring, the note's text and the owner's tags encrypted with it, sealed for everyone who has the
  note. That waits until everyone who has the note has an X-Wing key pair. Then it encrypts the
  note's history again with the new key. Each of these only goes through if nothing changed
  meanwhile; otherwise it's tried again later.
- Others who have a note encrypt their own tags for it again themselves, as nobody else can, and
  everyone's app seals their synced settings again.

What this doesn't do:

- Someone who recorded a note's text or key from before the rotation, sealed with X25519, could
  still decrypt that copy with a quantum computer. Rotating protects what's written after it, and
  what the server keeps from then on.
- The server can tell that a key ring is sealed with X-Wing, and for how many keys, but not for
  whose X-Wing key. So it relies on the apps to seal for the right people, as it already did.
- Sharing still relies on the server handing out the right public key, as above.
