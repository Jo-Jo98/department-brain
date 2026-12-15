# Department Brain: test lab

A small lab that runs the server on your own computer with an invented sales and HR "brain", and scripted checks that try to break its rules.

Everything here is for tests. The documents are made up. The keys in `settings/en-quire.config.yaml` are fixed test values that protect nothing. The lab listens on `127.0.0.1` only.

## What you need

- macOS, with git and Node 22 or later. The scripts were written and run on macOS only.
- Google Chrome, for the browser check only.
- Port 3199 free. The refusal check also uses port 3198.

## Try it in five minutes

From the top of the repository:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run build
sh lab/make-sample-brain.sh lab
sh lab/tests/make-settings.sh
sh lab/tests/reset.sh
```

You should see `sample brain created:`, then `wrote en-quire.config.yaml`, and last a line that ends `health: {"status":"ok","sessions":0}`.

Open `http://localhost:3199/review`. Sign in with one of the lab keys from `lab/en-quire.config.yaml`: the `manager` key shows the sales manager's view.

Stop the server with `kill $(cat lab/server.pid)`.

## Who is who

| Caller | May do |
|---|---|
| `rep` | Read `START-HERE.md`. Read and propose in `sales/playbooks`. |
| `manager` | Read `START-HERE.md`. Read, propose and approve in all of `sales`. |
| `hr` | Read, write and propose in `hr`. |
| `owner` | Read, propose and approve everything. |
| `outsider` | A valid key with access to nothing that exists. |

Each restricted document carries one made-up marker word, such as `ZEBRAFLOOR` in the pricing document, so a leak is easy to spot.

## Run the checks

```bash
sh lab/tests/reset.sh
node lab/tests/leak-test.mjs
sh lab/tests/reset.sh
node lab/tests/review-flow.mjs
node lab/tests/browser-check.mjs
```

| Check | What it does | Expected |
|---|---|---|
| `leak-test.mjs` | 105 attempts to see restricted content as a sales rep and as an outsider: listings, search, path tricks, links, status, waiting changes, writes. | `105 probes: 0 LEAK, 4 to look at, 101 clean` |
| `review-flow.mjs` | Asks for changes through the AI-tool door, then approves and rejects on the review page. | `22 checks, 0 failed` |
| `browser-check.mjs` | Drives Google Chrome through sign-in, browse, new folder, approve, reject and sign-out. | `34 browser checks, 0 failed` |
| `restore-check.mjs` | Backs up the running lab, encrypts and restores it, starts a second server from the copy and compares what four people see on both. Run it after `browser-check.mjs`. Needs `gpg`. | `10 restore checks, 0 failed` |

Run them in that order. The browser check uses the changes that the review flow leaves waiting.

The 4 leak-test results to look at are expected. Three show the name of the pricing document to the rep, because a playbook the rep may read holds a link to it. The server never confirms that the document exists and never shows its content. The fourth is a manager's change to a playbook, which the rep may see.

## Check what the server refuses when people sign in with tokens

The checks above use fixed keys. This one signs people and AI tools in with tokens shaped like Microsoft Entra ID's. A stand-in sign-in service issues them, because a real tenant will not issue a bad token on request. It needs no tenant and no secret.

```bash
PRECHECK=1 CONFIG=en-quire.standin.config.yaml sh lab/tests/start-entra.sh
node lab/tests/entra-refusal-check.mjs
```

Expected: `36 refusal checks, 0 failed`.

It checks that the server refuses a person with no role, a token meant for another app, an AI tool that is not on the allowed list, a token without the permission, a token without the person's ID, and a person who tries to approve their own change under a different username.

A pass proves what the server does with each kind of token. It proves nothing about how a real tenant is set up.

## Use a real Microsoft Entra tenant

You need two app registrations in a tenant you administer: one for the brain, with app roles `sales-manager`, `sales-rep` and `hr`, a scope named `brain.access` and access token version 2. And one for each AI tool, as a public client that has been granted that scope.

The brain app also needs the server's address as a second Application ID URI. In the app's manifest, add `http://localhost:3199/mcp` to `identifierUris`, below the `api://` line, with no slash at the end. An AI tool sends that address to Entra with its sign-in, and Entra refuses with `AADSTS9010010` unless the scope it asks for starts with the same address.

1. Copy `entra-ids.env.example` to `entra-ids.env` and put in your tenant ID and the two application IDs.
2. Run `sh lab/tests/make-settings.sh`. It writes the two Entra settings files.
3. Create a client secret for the brain app. Type `sh lab/tests/save-secret.sh`, copy the secret's Value in the portal, then press Return. The helper saves it to a file only you can read and never prints it.
4. Run `sh lab/tests/start-entra.sh` for people on Entra, or `CONFIG=en-quire.entra-full.config.yaml sh lab/tests/start-entra.sh` for people and AI tools on Entra.
5. Open `http://localhost:3199/review`. It must say `localhost`.
6. Connect an AI tool to `http://localhost:3199/mcp` with its own application ID. Claude Code 2.1.348 has been connected this way against a real tenant.

## The scripts

| Script | What it does |
|---|---|
| `make-sample-brain.sh` | Creates the seven sample documents and their first commit in `brain/`. |
| `tests/make-settings.sh` | Writes the settings files from the templates in `settings/`. It keeps a file that already exists. |
| `tests/reset.sh` | Resets the sample brain, deletes waiting changes, decisions and logs, and starts the server with lab keys. |
| `tests/start-entra.sh` | The same reset, then starts in a token mode. `CONFIG=` picks the settings file. `PRECHECK=1` uses a placeholder secret. |
| `tests/start.sh` | Starts or restarts the server and keeps everything. `CONFIG=` picks the settings file. |
| `tests/save-secret.sh` | Saves a client secret from the clipboard. macOS only. |
| `tests/seed-proposals.mjs` | Puts three changes in the queue with the lab keys. |
| `tests/entra-precheck.mjs` | Drives Chrome to Microsoft's sign-in prompt to confirm the app registration is accepted. |
| `tests/standin-idp.mjs` | The stand-in sign-in service that the refusal check starts. |
| `tests/list-tools.mjs` | Lists the tools the server offers an AI tool. |
| `tests/mcp.mjs` | A helper that the checks use. |

The lab writes its working files beside the scripts: `brain/`, `logs/`, `evidence/`, the database, the generated settings files and, if you use Entra, your IDs and secret. The `.gitignore` in this folder keeps all of them out of git.
