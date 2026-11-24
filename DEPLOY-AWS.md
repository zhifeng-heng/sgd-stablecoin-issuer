# Deploying the sandbox to AWS

This guide runs the sandbox on **one small AWS machine**. Terraform sets up the machine, backups and alarms. It is the same Docker Compose stack as [DEPLOY.md](DEPLOY.md), on the **Base Sepolia** test network. When you are done you will have three addresses:

| Address (example) | What it is |
|---|---|
| `https://sandbox.example.com` | The web app: front page, guided demo (`/demo`), control room (`/showroom`), start page (`/start`), officer console (`/console`), developer portal (`/developers`), flow tracker (`/flows/...`) |
| `https://api.sandbox.example.com` | The issuer API. Partners use `/v1`; the reference is at `/v1/docs` |
| `https://bank.sandbox.example.com` | The sandbox bank's API. Partners fund test accounts and send transfers here |

It costs about **US$25–30 a month** (see [Monthly cost](#16-monthly-cost-approximate)).

> **Status of this guide.** Nothing in it has been run against AWS yet. The author had no permission to touch an AWS account. Here is what was checked offline:
>
> - The Terraform passes `fmt`, `validate`, tflint (AWS rules) and checkov.
> - The exact stack the machine runs passed the full end-to-end test (226 checks) on an arm64 computer:
>   - images only, the AWS compose file, Parameter-Store-style settings;
>   - memory limits and a CPU cap smaller than the machine's.
> - The machine's first-boot script ran in an Amazon Linux 2023 container: packages, swap, data disk, systemd units, CloudWatch agent settings.
> - The deploy and backup scripts ran against stand-ins for AWS.
>
> The AWS side itself is untested: EC2, Parameter Store, ECR, the alarms, DNS and the certificates. Expect to be the first.

---

## How it fits together

```
                      Internet
                         │  ports 80 and 443 only (no SSH)
         Elastic IP ─────┤  three DNS A records point here
        ┌────────────────▼──────────────────────────────────────────┐
        │ EC2 t4g.small · Amazon Linux 2023 · arm64                 │
        │   docker compose (the same stack as DEPLOY.md):           │
        │     web (Caddy: HTTPS with Let's Encrypt, the web app)    │
        │     issuer ── bank ── postgres                            │
        │   /data: a separate disk with all Docker data and the     │
        │          deployed stack, so the machine can be replaced   │
        └───────────────────────────────────────────────────────────┘
  Around it: ECR (images) · Parameter Store (settings and secrets)
             Session Manager / Run Command (access, deploys)
             CloudWatch (logs, metrics, alarms) · daily disk snapshots
             nightly pg_dump to S3 · Route 53 health check · budget
```

- **Code to images.** Your computer builds the three images (issuer, bank, web) for arm64 and pushes them to ECR. The machine never builds; it only pulls.
- **Settings.** Terraform writes the non-secret settings to Parameter Store under `/vanda/sandbox/`: hostnames, chain, where the images are.
- **Secrets.** `npm run aws:put-secrets` writes the secrets next to them as encrypted SecureString parameters, straight from your files: keys, passwords, the RPC URL. They never pass through Terraform, so they are not in its state.
- **On the machine.** A systemd unit, `vanda.service`, runs at boot and on every deploy:
  1. turns Parameter Store into the stack's env file (readable only by root);
  2. pulls the release's images;
  3. runs `docker compose up -d`.
- **Deploys.** `npm run aws:deploy` reaches the machine through SSM Run Command. There is no SSH port and no SSH key.
- **One issuer, always.** The issuer keeps one queue of transactions per signing key, and two copies would sign conflicting transactions. This design never runs two:
  - there is one machine and one issuer container;
  - when it changes, docker compose creates the new container, then stops and removes the old one, and only then starts the new one. This was checked in the compose source (v5.7.0, the version the machine installs) and by watching container events locally: old issuer gone at 0.2 s, new one started at 1.4 s.
  - Never run a second copy with the same keys elsewhere, for example the DEPLOY.md server, at the same time.

---

## 1. Prerequisites

On **your computer** (this guide assumes a Mac; Linux works the same):

1. **An AWS account.** A separate account just for the sandbox keeps the bill and permissions simple. The person running Terraform needs administrator rights, because it creates IAM roles.
2. **AWS CLI v2** with a **named profile**. Either:
   - with IAM Identity Center (SSO):
     ```bash
     aws configure sso --profile vanda     # follow the prompts
     aws sso login --profile vanda
     ```
   - or with an access key:
     ```bash
     aws configure --profile vanda
     ```

   Then, in every terminal you use for this guide:
   ```bash
   export AWS_PROFILE=vanda
   aws sts get-caller-identity           # shows your account ID: you are logged in
   ```
3. **Pick a region.** The default is `ap-southeast-1` (Singapore). Use the same region everywhere below.
4. **Terraform 1.10 or newer** (`terraform version`). Or **OpenTofu 1.10 or newer**: everything here works with it unchanged. Type `tofu` instead of `terraform`, and `export TF=tofu` so the scripts use it too.
5. **Docker Desktop**, running. It builds the images.
6. **Node 22** or newer, and `npm run setup` done once in this folder.
7. *Optional:* the **Session Manager plugin** for a shell on the machine from your terminal: `brew install --cask session-manager-plugin`. Without it, use the shell in the AWS console (step 14).
8. **A domain** you control, and **an RPC URL for Base Sepolia** ([DEPLOY.md, step 3](DEPLOY.md#3-get-an-rpc-url-for-base-sepolia)).

## 2. Bootstrap the state bucket

Terraform remembers what it created in a **state** file. This one-off step makes a private, versioned, encrypted S3 bucket to hold it. Locking uses a lock file in the same bucket; no DynamoDB table is needed.

```bash
cd infra/terraform/bootstrap
terraform init
terraform apply -var region=ap-southeast-1        # type "yes"
terraform output -raw backend_hcl > ../envs/sandbox/backend.hcl
```

This small root keeps its own state in `bootstrap/terraform.tfstate`. It only describes the bucket. Keep the file; if it is lost, nothing breaks.

## 3. Fill in `terraform.tfvars`

```bash
cd ../envs/sandbox
cp terraform.tfvars.example terraform.tfvars
```

Open `terraform.tfvars` and set:

| Variable | What to put |
|---|---|
| `region` | Your region, e.g. `ap-southeast-1` |
| `web_hostname`, `api_hostname`, `bank_hostname` | Three names in your domain, e.g. `sandbox.example.com`, `api.sandbox.example.com`, `bank.sandbox.example.com` |
| `acme_email` | Your email. Let's Encrypt sends certificate notices there |
| `alert_email` | Where alarms and budget warnings go |
| `dns_mode` | `"route53"` if your domain is a Route 53 hosted zone, otherwise `"external"` (step 6) |
| `route53_zone_id` | Only for `route53` mode: the hosted zone ID, e.g. `Z0123456789ABCDEFGHIJ` |

Everything else has a sensible default; the example file lists the useful ones:
- `instance_type` and `cpu_credits`;
- `monthly_budget_usd` (default US$50);
- the backup settings;
- `extra_settings`, for optional tuning from `deploy/.env.example` such as `CONFIRMATIONS`.

Nothing in this file is secret.

## 4. `terraform init` and `terraform plan`

```bash
terraform init -backend-config=backend.hcl
terraform plan -out=tfplan
```

**Reading the plan.** Terraform lists every resource it would create, change or destroy, then a summary such as `Plan: 74 to add, 0 to change, 0 to destroy.`

On the first run everything is "to add". The main items:
- the network (VPC, subnet, internet gateway, firewall);
- `module.host.aws_instance.host` (the machine), `aws_ebs_volume.data` (the data disk) and `aws_eip.host` (the fixed IP);
- three ECR repositories;
- the settings in Parameter Store;
- alarms, the health check and the budget.

On later runs, read every line that says **must be replaced**:
- `module.host.aws_instance.host`: the machine will be rebuilt. Data survives on `/data`, but there are a few minutes of downtime.
- `module.host.aws_ebs_volume.data`: this should never appear unless you are restoring a snapshot on purpose (step 14). If you see it otherwise, stop and do not apply.

## 5. `terraform apply`

```bash
terraform apply tfplan
```

It takes about five minutes. Afterwards:

- **Confirm two emails** from AWS Notifications ("Subscription confirmation"), one per alarm topic. Until you click them, alarms send nothing.
- The machine sets itself up in the background, for about 5 minutes: packages, Docker, the data disk, the CloudWatch agent. Check that it is ready:
  ```bash
  aws ssm describe-instance-information --region ap-southeast-1 \
    --filters "Key=InstanceIds,Values=$(terraform output -raw instance_id)" \
    --query 'InstanceInformationList[].PingStatus' --output text      # "Online"
  ```
- Expect an **ALARM email for the API health check** soon, because nothing is deployed yet. It clears after step 11. A new machine also starts with almost no CPU credits, so the CPU credit alarm may fire once in the first hour.

Useful outputs: `terraform output` shows `elastic_ip`, `dns_records`, `urls`, `instance_id` and more.

## 6. DNS

The three names must point at the Elastic IP **before the stack first starts** (step 11). Caddy on the machine gets its HTTPS certificates from Let's Encrypt, which checks the names over port 80. If the names point elsewhere, the certificate requests fail. After a few failures Let's Encrypt makes you wait an hour.

- **`dns_mode = "route53"`**: Terraform already created the three records. Nothing to do.
- **`dns_mode = "external"`**: add exactly the records Terraform prints, at your DNS provider:
  ```bash
  terraform output dns_records
  ```
  | Name | Type | Value | TTL |
  |---|---|---|---|
  | `sandbox.example.com` | A | the Elastic IP | 300 |
  | `api.sandbox.example.com` | A | the Elastic IP | 300 |
  | `bank.sandbox.example.com` | A | the Elastic IP | 300 |

  On Cloudflare, set them to **DNS only** (grey cloud), not proxied.

Check before going on (it can take a few minutes):
```bash
dig +short sandbox.example.com
dig +short api.sandbox.example.com
dig +short bank.sandbox.example.com     # all three: the Elastic IP
```

No certificate records are needed: there is no AWS certificate in this design. The Elastic IP stays the same even when the machine is replaced.

## 7. Signing keys and the contract

On your computer, as in [DEPLOY.md, steps 4 and 5](DEPLOY.md#4-make-the-six-signing-keys-and-fund-them):

```bash
npm run keys:new            # six keys into .env.testnet (0600); prints the addresses to fund
# fund the addresses from a faucet, put RPC_URL=... into .env.testnet, then:
npm run deploy:testnet      # deploys the contract, writes contracts/deployments/84532.json
```

The deployment record `contracts/deployments/84532.json` is **baked into the issuer image** in step 9, so the machine needs no extra file. It holds the contract address and ABI and is not secret.

## 8. Put the secrets

Make the officer and admin logins file. It is kept out of git:

```bash
cp deploy/aws/staff-users.example.json .staff-users.json
chmod 600 .staff-users.json
```

Edit it to hold real people, their roles and passwords of 12 or more characters. The roles are the same as in [DEPLOY.md, step 7](DEPLOY.md#7-fill-in-the-settings):
- `treasury` and `compliance` approve;
- `admin` creates partners and uses the controls.

Above S$10,000 a mint needs two different officers. Do not use a single quote (`'`) in names or passwords.

Then:

```bash
npm run aws:put-secrets
```

It writes these as SecureString parameters under `/vanda/sandbox/`:
- from `.env.testnet`: the six `*_PRIVATE_KEY` values and `RPC_URL`;
- from `.staff-users.json`: `STAFF_USERS`;
- freshly generated, once: `POSTGRES_PASSWORD`, `ISSUER_DB_PASSWORD`, `BANK_DB_PASSWORD`, `BANK_API_KEY`, `BANK_WEBHOOK_SECRET` and `TRACKING_SECRET`.

It prints names only, never values. Values never appear on a command line: each one goes to the AWS CLI through a private temporary file that is deleted at once.

Running it again is safe. It updates the values that come from your files and keeps the generated ones. Add `--dry-run` to see what it would do.

## 9. Build and push the images

With Docker Desktop running:

```bash
npm run aws:build-push
```

It builds the issuer, bank and web images for `linux/arm64` and pushes them to ECR with one release tag, the current UTC date and time (e.g. `20261122-091500`). The web app has the API addresses baked in at this point. The tag is remembered for the next step. ECR keeps the last 10 images of each.

## 10. Databases

Nothing to do. On its first start, Postgres creates the `issuer` and `bank` databases and logins from the passwords in Parameter Store (`deploy/postgres/init.sh`), exactly as on the single server.

## 11. Deploy

```bash
npm run aws:deploy
```

This:
1. sends the stack files and the release tag to the machine through SSM Run Command;
2. restarts `vanda.service` there: it reads Parameter Store, pulls the images and starts the stack, and its output is shown here;
3. calls `https://<api host>/health` until it answers.

The first deploy takes a few minutes: image downloads, database creation, certificates and the OFAC sanctions list.

Then check in a browser:
- `https://api.sandbox.example.com/health` shows `"ok":true` and, within a minute or two, `"sanctionsLoaded":true`;
- `https://api.sandbox.example.com/v1/docs` shows the API reference;
- `https://sandbox.example.com/console` shows the login page.

## 12. The web app

Nothing extra: Caddy in the `web` image serves it. If you ever change a hostname, run `npm run aws:build-push` and `npm run aws:deploy` again, because the web app has the API addresses baked in.

## 13. Create the first partner

```bash
npm run aws:create-partner -- --name "Example Payments Pte Ltd" --country SG
```

This logs in to the hosted issuer as the first admin in `.staff-users.json`, without the password ever being on the command line. It prints the partner's API key and sandbox bank login **once**. Send them over a secure channel, as in [DEPLOY.md, step 9](DEPLOY.md#9-create-the-first-partner). Add `--wallet 0x...` to register the partner's first wallet.

---

## 14. Everyday operations

### Deploy a new version, or roll back

```bash
npm run aws:build-push        # new images, new tag
npm run aws:deploy            # deploys the tag just pushed
npm run aws:deploy -- 20261120-170000     # any of the last 10 tags: this is a rollback
```

A deploy restarts only the containers that changed. Each restart takes the service away for a few seconds to a minute. The issuer is stopped before the new one starts (see "One issuer, always").

### Change a setting

- **Non-secret settings:** edit `terraform.tfvars` (for example `extra_settings`), then `terraform apply`, then `npm run aws:deploy` (same tag) so the stack picks them up.
- **Secrets:** see "Rotate secrets" below.

### View logs

- **CloudWatch console:** Logs → Log groups → `/vanda-sandbox/issuer` (and `/bank`, `/postgres`, `/web`). Kept 30 days.
- From your terminal:
  ```bash
  aws logs tail /vanda-sandbox/issuer --follow --region ap-southeast-1
  npm run aws:host-run -- /data/vanda/bin/vanda-compose.sh ps
  npm run aws:host-run -- /data/vanda/bin/vanda-compose.sh logs --tail 100 issuer
  ```

### A shell on the machine (no SSH)

- **AWS console:** EC2 → Instances → the instance → **Connect** → **Session Manager** → Connect.
- **Terminal** (with the Session Manager plugin):
  ```bash
  aws ssm start-session --region ap-southeast-1 --target "$(terraform -chdir=infra/terraform/envs/sandbox output -raw instance_id)"
  ```

Then `sudo -i`. The stack is in `/data/vanda/stack`. `/data/vanda/bin/vanda-compose.sh` is docker compose with the right files, e.g. `vanda-compose.sh ps`. The first-boot log is `/var/log/cloud-init-output.log`, and `journalctl -u vanda` shows every start of the stack.

### Rotate secrets

| What | How | What happens |
|---|---|---|
| A staff password; add or remove a staff user | Edit `.staff-users.json`, then `npm run aws:put-secrets`, then `npm run aws:deploy` | The issuer restarts with the new logins. A removed user's sessions stop at once; other existing sessions run until they expire (12 hours). To end all sessions, see below the table. |
| A partner's API key | Console, or `POST /api/partners/<id>/api-keys` as admin | A new key is shown once; the old one stops working immediately. |
| `BANK_API_KEY`, `BANK_WEBHOOK_SECRET` | `npm run aws:put-secrets -- --rotate BANK_API_KEY,BANK_WEBHOOK_SECRET`, then `npm run aws:deploy` | The bank and the issuer restart together, in one deploy. |
| `TRACKING_SECRET` | `npm run aws:put-secrets -- --rotate TRACKING_SECRET`, then `npm run aws:deploy` | Every tracking link already handed out stops working. |
| `RPC_URL` | Change it in `.env.testnet`, then `npm run aws:put-secrets`, then `npm run aws:deploy` | |
| A database password (`ISSUER_DB_PASSWORD`, `BANK_DB_PASSWORD`, `POSTGRES_PASSWORD`) | Rarely needed: the database is reachable only inside the machine's Docker network. Follow the three steps below the table. | |
| The six signing keys | Not automated | As in [DEPLOY.md, step 10](DEPLOY.md#10-rotate-secrets): on-chain role changes, or a fresh contract ("Start over" below). |

Ending every staff session at once:
```bash
npm run aws:host-run -- "/data/vanda/bin/vanda-compose.sh exec -T postgres psql -U postgres -d issuer -c 'UPDATE issuer.staff_sessions SET revoked_at = now() WHERE revoked_at IS NULL'"
```

Changing a database password (here the issuer's; use `bank` and `BANK_DB_PASSWORD` for the bank, or `postgres` and `POSTGRES_PASSWORD` for the superuser):

1. On your computer, write a new value to Parameter Store:
   ```bash
   npm run aws:put-secrets -- --rotate ISSUER_DB_PASSWORD --allow-db
   ```
2. In a shell on the machine (`sudo -i`), set the same value inside Postgres. The value is read from Parameter Store and passed on stdin, never shown:
   ```bash
   cd /data/vanda/stack && . /etc/vanda/host.env
   NEW=$(aws ssm get-parameter --region "$AWS_REGION" --name "$SSM_PATH/ISSUER_DB_PASSWORD" --with-decryption --query Parameter.Value --output text)
   printf "ALTER ROLE issuer PASSWORD :'pw';\n" | /data/vanda/bin/vanda-compose.sh exec -T postgres psql -U postgres -v pw="$NEW"
   unset NEW
   ```
3. On your computer: `npm run aws:deploy`.

### Top up gas

Every mint, redemption, freeze or attestation is paid in test ETH by the key that sends it.
- The issuer reports each key's balance every 5 minutes. An alarm emails you when one falls below 0.005 ETH (`low_gas_eth`); the email names the role.
- The console's gas panel shows the same, with the addresses.
- Send test ETH from a faucet or a wallet ([DEPLOY.md, step 11](DEPLOY.md#11-keep-the-keys-topped-up-with-gas)). Nothing needs restarting.

If you prefer to look yourself: the officer console shows every key's balance and marks it **low**.

### Backups

Two kinds, both automatic:
- **Daily snapshot of the data disk** at 18:00 UTC (02:00 in Singapore), kept 7 days (`snapshot_retention_days`). It holds everything: both databases, certificates and the deployed stack. Find them in the console: EC2 → Snapshots, tag `VandaSnapshot`.
- **Nightly `pg_dump`** of both databases at about 17:30 UTC to the S3 bucket in `terraform output backup_bucket`, kept 30 days. The machine may write and read there but not delete; the bucket keeps old versions. Turn it off with `pg_dump_backups = false`.
  - Take one now: `npm run aws:host-run -- systemctl start vanda-backup`.
  - Check the last run: `npm run aws:host-run -- systemctl status vanda-backup --no-pager`.

**Keep the books and the chain in step.** A restore brings back the databases as they were, but not the chain: anything minted or redeemed after the backup stays on the chain. Afterwards the console's reconciliation shows the difference. For a sandbox, starting over (below) is often simpler than restoring an old backup.

### Restore from a pg_dump

In a shell on the machine (`sudo -i`). Always restore **both** databases from the **same night**: the issuer's and the bank's books must match.

```bash
cd /data/vanda/stack && . /etc/vanda/host.env
B=$(sed -n "s/^BACKUP_BUCKET='\(.*\)'$/\1/p" .env)
aws s3 ls "s3://$B/pg/issuer/" --region "$AWS_REGION"          # pick a time stamp
T=2026-11-21T1730Z                                               # the one you picked
aws s3 cp "s3://$B/pg/issuer/issuer-$T.dump" /data/vanda/restore-issuer.dump --region "$AWS_REGION"
aws s3 cp "s3://$B/pg/bank/bank-$T.dump" /data/vanda/restore-bank.dump --region "$AWS_REGION"
/data/vanda/bin/vanda-compose.sh stop issuer bank
for db in issuer bank; do
  /data/vanda/bin/vanda-compose.sh exec -T postgres pg_restore --username=postgres --dbname=$db \
    --clean --if-exists --single-transaction < /data/vanda/restore-$db.dump
done
/data/vanda/bin/vanda-compose.sh start bank issuer
rm /data/vanda/restore-*.dump
```

This exact sequence was tested locally against the stack.

### Restore from a snapshot

This replaces the whole data disk, and with it the machine.

1. Find the snapshot ID (`snap-...`) in EC2 → Snapshots (tag `VandaSnapshot`).
2. In `terraform.tfvars`, set `data_volume_snapshot_id = "snap-..."`.
3. Replace the disk on purpose:
   ```bash
   terraform plan -replace=module.host.aws_ebs_volume.data -out=tfplan
   ```
   The plan replaces the data volume, its attachment and the instance. Terraform takes a final snapshot of the old volume before deleting it.
4. `terraform apply tfplan`. The new machine finds the restored disk and starts the stack from it, with the release that was deployed when the snapshot was taken.

Setting or clearing `data_volume_snapshot_id` on its own never replaces the disk. Only `-replace` does.

### Replace the machine

Use this for a newer Amazon Linux image, or a machine that misbehaves. The data disk, the Elastic IP and DNS stay; downtime is about 5–10 minutes.

```bash
terraform apply -replace=module.host.aws_instance.host
```

Terraform:
1. stops the old machine, so Postgres shuts down cleanly;
2. moves the data disk to a new machine with the latest Amazon Linux 2023 image.

The new machine's first-boot script finds the existing disk and **does not format it**: it only formats a brand-new, empty disk. It then starts the stack from it. Any change to the first-boot script in `modules/host` also replaces the machine this way, and the plan says so.

### Operating system updates and reboots

- Security updates install automatically every day (`dnf-automatic`, security only).
- A **kernel** update takes effect only after a reboot. Check, and reboot if needed:
  ```bash
  npm run aws:host-run -- dnf needs-restarting -r
  aws ec2 reboot-instances --region ap-southeast-1 --instance-ids "$(terraform -chdir=infra/terraform/envs/sandbox output -raw instance_id)"
  ```

  The stack comes back by itself after a reboot.
- Docker itself can also be updated; that restarts the containers for a moment.

### A bigger or smaller machine

Change `instance_type` (e.g. `t4g.medium`, 4 GiB) and `terraform apply`. AWS stops the machine, changes its type and starts it again, with the same disk and IP: a minute or two of downtime. It must stay a Graviton (`...g`) type, because the images are arm64.

### Start over with a fresh contract

The books are tied to one contract, as on the single server.

1. New keys if you like, then `npm run deploy:testnet`.
2. `npm run aws:put-secrets` (new keys), then `npm run aws:build-push` (new deployment record in the image).
3. Wipe the two databases on the machine. Certificates are kept:
   ```bash
   npm run aws:host-run -- "/data/vanda/bin/vanda-compose.sh down && docker volume rm vanda_pgdata vanda_issuer-data"
   ```
4. `npm run aws:deploy`.

### Tear down

1. Let Terraform delete the backup bucket with its files: set `backup_bucket_force_destroy = true` in `terraform.tfvars`, then `terraform apply`.
2. Delete everything Terraform made:
   ```bash
   terraform destroy
   ```

   The data disk gets one final snapshot first. There is no deletion protection on the machine, on purpose: its data lives on the separate disk, which has daily snapshots, nightly dumps and that final snapshot.
3. Delete what Terraform did not make.
   - The secrets from step 8. This prints only names:
     ```bash
     aws ssm get-parameters-by-path --region ap-southeast-1 --path /vanda/sandbox --recursive \
       --query 'Parameters[].Name' --output text | xargs -n 10 aws ssm delete-parameters --region ap-southeast-1 --names
     ```
   - The snapshots: EC2 → Snapshots, tag `VandaSnapshot`, plus the final snapshot. Delete them when you no longer need them; they cost a few cents a month.
4. Finally, if you like, the state bucket. In `infra/terraform/bootstrap/main.tf`, remove the `lifecycle { prevent_destroy = true }` block. Empty the bucket in the S3 console ("Empty", which also deletes the old versions), then `terraform destroy` in `bootstrap/`.

---

## 15. Sizing: measured

The question was: does one t4g.small (2 arm64 vCPUs, 2 GiB, a CPU baseline of 20% per vCPU) carry this stack? Here is what was measured. The real production images ran under Docker on an arm64 Apple M1 Pro (a Linux VM with 8 vCPUs and 9.7 GiB). Chain id 31338, 200 ms blocks, 2 confirmations, the real OFAC list. The full end-to-end test went through Caddy over HTTPS.

Sampling had two sources:
- `docker stats` every 2 s (about every 4 s in practice, since each call takes 2 s). Its memory figure includes active page cache.
- The containers' cgroup files read every 0.5 s. They give process memory (`anon`) and exact CPU time.

| Container | Idle memory | Peak memory (startup) | Peak memory (e2e) | Peak CPU | Mean CPU over e2e |
|---|---|---|---|---|---|
| issuer | 99 MiB (process 90) | 294 MiB (process 286) | 132 MiB | 122% of a core at startup; 22–45% in e2e | 5.5–6.7% |
| bank | 120 MiB (process 52) | 132 MiB | 125 MiB | 62% at startup; 8% in e2e | 0.9–1.1% |
| postgres | 34 MiB (process 8) | 37 MiB | 57 MiB | 6% | 2.0% |
| web (Caddy) | 64 MiB (process 17) | 64 MiB | 69 MiB | 10% at startup; 1% in e2e | 0.1–0.3% |
| **stack** | **318 MiB** (process 173) | **516 MiB** (process 365) | **376 MiB** (process 212) | 125% at startup | **10–12.5%** of one core; idle 4.1% |

Process memory is the `anon` figure, which leaves out cache the kernel can reclaim.

- **It fits in memory comfortably.** Two further runs passed the full test, both with no out-of-memory kills and no restarts:
  - With every container capped near its peak (issuer 384 MiB, bank and Postgres 192 MiB, Caddy 96 MiB, 864 MiB in all), on two shared CPUs, with images only and the AWS compose file.
  - With all four containers sharing 1.6 GiB and **0.25 of a CPU** in total, under the AWS compose file's own limits. That roughly matches a t4g.small held to its baseline once its credits run out.

  The memory the operating system, Docker and the AWS agents take on the machine itself was not measured; expect a few hundred MB. A 2 GB swap file is the safety margin.
- **The CPU is mostly idle.** The figures are for an M1 Pro core, which is faster than a Graviton2 core; as a rough rule, count 1.5–2 times as much on the t4g. That is still about 6–8% of one vCPU idle, against a baseline of 40% of one vCPU (2 × 20%), so the machine earns CPU credits all day. At the 0.25-CPU cap, startup took 39 s instead of 18–27 s and the end-to-end test took 110 s instead of 88 s. Everything still passed.
- **Default `cpu_credits = "unlimited"`.** It is never slowed down, and costs nothing extra while the 24-hour average stays below the baseline. Choose `"standard"` for a hard cost ceiling instead.
- **Building the images** (`docker compose build`, all three in parallel, cold cache, including base image downloads) took 29 s on the laptop. Build memory peaked at 441 MiB of process memory, or 1.3 GiB counting page cache. The machine never builds.
- **Settings in use.**
  - Postgres runs on its defaults: `shared_buffers` 128 MB, `max_connections` 100, `work_mem` 4 MB.
  - No Node heap limit is set. Node 22 sizes its heap from the container's memory limit: 259 MiB under a 384 MiB limit.
  - Each Node service runs as three processes (tsx, node, esbuild).
  - The AWS compose file gives each container a ceiling of about twice its peak: issuer 768 MiB, bank 384, Postgres 512, Caddy 256.

## 16. Monthly cost (approximate)

On-demand prices in Singapore (`ap-southeast-1`) as of late 2026, in US dollars. Prices change; check the [AWS Pricing Calculator](https://calculator.aws/) for your region.

| Item | Approx. per month |
|---|---|
| EC2 t4g.small, 730 hours at about US$0.021 | US$15.50 |
| Public IPv4 address (the Elastic IP), US$0.005 an hour | US$3.65 |
| EBS gp3 disks: 16 GB root + 20 GB data, about US$0.096/GB | US$3.50 |
| EBS snapshots: 7 daily, incremental, a few GB, US$0.05/GB | US$0.25 |
| ECR: 10 images per repository, mostly shared layers, about US$0.10/GB | US$0.20 |
| CloudWatch: 13 alarms (US$0.10 each), 10 custom metrics (US$0.30 each), under 1 GB of logs | US$1–4.50 (the always-free tier covers 10 alarms, 10 metrics and 5 GB of logs) |
| Route 53 health check, HTTPS, on an AWS address | US$1.50 |
| Route 53 hosted zone (only with `dns_mode = "route53"`) | US$0.50 |
| S3 for the pg_dump files (a few MB) and the state bucket | under US$0.10 |
| Parameter Store standard, Session Manager, Run Command, snapshot policy, 2 budgets, SNS email | US$0 |
| Data out to the internet (the first 100 GB a month are free) | about US$0 |
| **Total** | **about US$25–30** |

CPU credits in `unlimited` mode add nothing while the 24-hour average CPU stays under the baseline, and the measured stack is far under it. At the very worst, flat out all month, they add about US$47. The budget alarm (US$50) watches the whole account. A one-year Savings Plan cuts the EC2 line by roughly a third.

## 17. If something goes wrong

| Symptom | Likely cause |
|---|---|
| `aws:deploy` says it cannot send the command | The machine is not online in Systems Manager yet (it takes about 5 minutes after the first apply), or it is stopped. See step 5's check. For the first-boot log: `aws ec2 get-console-output --region ap-southeast-1 --instance-id <id> --latest --output text`. |
| Deploy output: `missing or empty in Parameter Store: ...` | Run `npm run aws:put-secrets` (step 8). |
| Deploy output mentions `pull access denied` or `not found` | The tag is not in ECR. Run `npm run aws:build-push` first. |
| The certificate is invalid, or the health check fails right after the first deploy | DNS does not point at the Elastic IP yet (step 6). Fix it, wait a few minutes, then `npm run aws:deploy` again. After several failed attempts Let's Encrypt makes you wait an hour. |
| Health check alarm | `npm run aws:host-run -- /data/vanda/bin/vanda-compose.sh ps`, then the issuer's log group. |
| Memory or disk alarm | `npm run aws:host-run -- free -m` and `df -h / /data`. For disk: `docker system df`; old images are pruned at each deploy. |
| Issuer refuses: `This database holds the books for contract ...` | The deployment record changed but the databases did not. See "Start over". |
| Anything else in the issuer log | The table in [DEPLOY.md, step 13](DEPLOY.md#13-if-something-goes-wrong) applies unchanged. |

## 18. Security notes

- **No SSH.** No port 22 and no key pair. Shell access and deploys go through Session Manager and Run Command, which IAM controls and CloudTrail logs.
- **Firewall.** In: 80 and 443 only. Out: TCP 80 and 443 only (`egress_tcp_ports`). Add a port if a partner's webhook endpoint uses another one.
- **IMDSv2 only, with a hop limit of 1.** The containers cannot reach the instance metadata service, so they cannot use the machine's AWS role.
- **The machine's role is least privilege.**
  - It may pull only its own three repositories.
  - It may read only `/vanda/sandbox/*` in Parameter Store. AWS's own Session Manager policy allows reading every parameter in the account, so an explicit deny takes that back.
  - It may put metrics only in the `CWAgent` namespace, and write only its own four log groups.
  - With backups on, it may write and read the backup files but not delete them.
- **Where secrets are.**
  - In Parameter Store, encrypted with the AWS managed key; not in Terraform state, not in the repo.
  - On the machine, in `/data/vanda/stack/.env` (root only, mode 0600) and in the containers' environments. Anyone with root on the machine, which includes anyone allowed to start a Session Manager session, can read them.
- **The RPC URL appears in the issuer's startup log line**, and so in CloudWatch Logs. Your provider key is part of it. This is existing app behaviour, unchanged here. Treat access to the log groups as sensitive, or ask for a small change to stop logging the full URL.
- **Disks and snapshots are encrypted** with the AWS managed EBS key.
- **Single machine, single zone.** There is no high availability.
  - EC2 moves the machine to new hardware if AWS's side fails (status check alarm with "recover") and reboots it if its operating system hangs (alarm with "reboot").
  - Data can be lost back to the last nightly dump or daily snapshot.
- **Deliberately accepted scanner findings** (checkov; each is also noted next to the resource in the code):
  - VPC flow logs off (cost, one host).
  - KMS customer keys not used for ECR, CloudWatch Logs, EBS or SNS. AWS managed or AWS owned encryption is on everywhere, and CloudWatch alarms cannot publish to an SNS topic encrypted with the AWS managed key.
  - No S3 access logging, cross-region replication or event notifications on the two buckets.
  - Port 80 open to the world: Let's Encrypt and the redirect to HTTPS need it.
  - Settings in Parameter Store as plain `String`. By design they are not secret; the secrets are SecureString.
  - Five-minute EC2 metrics instead of one-minute ones.
  - Log retention of 30 days rather than a year.
  - One false positive: the Route 53 A records do point at the Elastic IP.
- **No WAF.** Caddy and the app's own rate limits face the internet directly, as on the single server.

## 19. Upgrade path: the managed option

A more managed setup costs about **US$60–90 a month**:
- ECS Fargate for the issuer and bank;
- an Application Load Balancer with AWS certificates;
- RDS PostgreSQL;
- the web app on S3 and CloudFront.

Consider it when:
- partners depend on the sandbox and a minute of downtime per deploy, reboot or machine replacement starts to matter;
- you want managed database backups with point-in-time recovery, and no operating system to patch;
- you need several environments, more than one availability zone, or more capacity than one small machine;
- a bank partner or an auditor asks for managed services.

What carries over:
- the images;
- every environment variable;
- the contract and keys;
- the data, with `pg_dump` into RDS.

What has to change:
- The issuer must keep exactly one task: desired count 1, deployment minimum 0% and maximum 100%, no autoscaling.
- The app needs an option to trust the Amazon RDS certificate authority. RDS for PostgreSQL requires SSL, and the `pg` driver verifies certificates. This option is not built yet.
- Caddy is replaced by the load balancer, and the web app moves to S3 behind CloudFront, with its routes rewritten to `index.html`.

## 20. Moving to another cloud later

**Portable as they are:**
- the three images (also buildable for amd64);
- `deploy/docker-compose.yml`, Caddy and Let's Encrypt;
- Postgres (`pg_dump` and `pg_restore`);
- every setting in `deploy/.env.example`;
- the host scripts in `deploy/aws/` apart from their few `aws` CLI calls (Parameter Store, ECR login, S3 upload).

The plain single-server route in [DEPLOY.md](DEPLOY.md) already runs on any provider: Hetzner's arm64 CAX11, for example, costs a few euros a month.

**AWS-specific**, and to be rewritten for another cloud, module by module in `infra/terraform/modules/`:

| Module | AWS service | Typical equivalent elsewhere |
|---|---|---|
| `network` | VPC, subnet, internet gateway | GCP VPC; Azure VNet |
| `host` | EC2, EBS, Elastic IP, IAM role, SSM | GCP Compute Engine (Tau T2A, arm64), persistent disk, static IP, OS Login or IAP; Azure B-series arm64 VM, managed disk, Bastion |
| `ecr` | ECR | Artifact Registry; Azure Container Registry; GitHub Container Registry |
| `parameters` (and `put-secrets`) | Parameter Store | Secret Manager; Key Vault |
| `backup` | Data Lifecycle Manager, S3 | Snapshot schedules and Cloud Storage; Azure Backup and Blob Storage |
| `monitoring` | CloudWatch, SNS, Route 53 health check, Budgets | Cloud Monitoring uptime checks and budgets; Azure Monitor |
| `dns` | Route 53 (in `route53` mode only) | `external` mode is already provider-neutral |

The Terraform uses only the MPL-2.0 AWS provider and also runs on OpenTofu 1.10 or newer. Moving tools is therefore not a concern; only these modules change.
