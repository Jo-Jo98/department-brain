# Back up and restore a brain

Three small programs. Each brain has its own backup, with its own key.

| Program | Runs on | What it does |
|---|---|---|
| `snapshot.mjs` | The server | Writes one backup to standard output while the server runs. |
| `fetch-backup.mjs` | The backup machine | Asks the server for a backup, encrypts it as it arrives, and removes old ones. |
| `restore.mjs` | Where you restore to | Puts a backup into an empty folder and checks every part of it. |

## What is in a backup

- Every document with its whole history, the waiting changes and the rejected ones.
- The database: every decision with its reason, and the names of the people.
- The log files and the settings file.
- Files on disk that were never approved through the brain. They are kept apart.
- The sign-in service's signing keys, when the settings pin them in a file.

The client secret is never in a backup. Make a new one after a restore.

A backup ends with an error, and writes nothing, when the database, a folder or the logs that the settings name are not there.

A backup of an HR brain holds everything the HR brain holds. Give it the same protection.

## Why the backup machine asks

The server has no login to the backup machine and no copy of the private key. Someone who takes over the server cannot read, change or delete the backups that are already stored. The backup machine holds only the public key, so it cannot read them either.

They can send bad new ones. The fetch refuses anything that is not a whole backup, and when a backup is less than half the size of the last good one it stores it under a name that ends in `.check-this`, removes nothing, and raises an error every night until you have looked. It cannot notice a backup that looks right and holds wrong content. That would push out the good ones in time: after 30 days for the nightly ones and 12 months for the monthly ones. So practise a restore, and keep one monthly backup where the backup machine cannot remove it.

## Set it up

1. On a computer that is neither the server nor the backup machine, make a key for this brain. Give it a passphrase.

   ```bash
   gpg --quick-generate-key "Sales brain backup" future-default default never
   gpg --armor --export "Sales brain backup" > sales-public.asc
   ```

2. Keep the private key and its passphrase in your password manager or a safe. Without them no backup can be opened.

   ```bash
   gpg --armor --export-secret-keys "Sales brain backup"
   ```

3. On the backup machine, make a login key that is used for nothing else.

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/sales-brain-backup
   ```

4. On the server, in `~/.ssh/authorized_keys` of the account the brain runs under, add one line. It lets that key run this one command and nothing else.

   ```
   command="/usr/local/bin/node /opt/department-brain/scripts/backup/snapshot.mjs --config /srv/sales/brain.config.yaml",restrict ssh-ed25519 AAAA... sales-brain-backup
   ```

   Write the full path to `node`. The command `command -v node` on the server shows it. A login like this one does not look in the usual places.

5. On the backup machine, connect once by hand, so that it learns which server to trust. Compare the fingerprint it shows with the server's own before you answer `yes`.

   ```bash
   ssh -i ~/.ssh/sales-brain-backup -o IdentitiesOnly=yes brain@sales-server > /dev/null
   ```

   You should see `Backup written:` and what is in it.

6. Copy `fetch-backup.mjs` and `sales-public.asc` to the backup machine, and run it once by hand.

   ```bash
   node fetch-backup.mjs --name sales --key sales-public.asc --dir /backups/sales \
     -- ssh -i ~/.ssh/sales-brain-backup -o IdentitiesOnly=yes -o BatchMode=yes -o ServerAliveInterval=30 brain@sales-server
   ```

   You should see `saved`, the file name and its size.

7. Run the same command every night from the backup machine's scheduler. It ends with an error when anything goes wrong, and gives up after two hours: have the scheduler tell you. Also have something tell you when no new file has arrived for two days.

By default it keeps the newest backup of each of 30 days and of each of 12 months. Change that with `--keep-days` and `--keep-months`. Log lines live on inside old backups, so count that in when you decide how long to keep logs.

## Restore

1. Open the backup where the private key is.

   ```bash
   umask 077
   gpg --output brain.tar --decrypt sales-20260301T020000Z.tar.gpg
   ```

2. Restore it into a new folder. `restore.mjs` refuses a folder that holds anything.

   ```bash
   node scripts/backup/restore.mjs --from brain.tar --to /srv/sales-restored
   ```

   You should see the number of commits, waiting changes, rejected changes, decisions and log files, and then `every check passed`. If it says `NOT COMPLETE` instead, it lists what is missing.

3. Make a new client secret. Start the server with the settings file in the new folder.
4. Sign in and look at a document, the queue and the recent decisions.
5. Delete `brain.tar`. It is not encrypted.

Practise this every three months. `lab/tests/restore-check.mjs` does the whole round trip on the test lab.
