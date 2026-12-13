# Oracle Cloud Always Free VM — setup guide

Run n8n-lite + your other apps on ONE free VM that **never sleeps** (no 750h limit like Render).
Official limits: https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm
(Ampere A1 = **2 OCPU / 12 GB RAM total**, all month, free forever. Ignore old tutorials
saying 4 OCPU / 24 GB — halved in June 2026.)

## Step 1 — Create the free account
1. Go to https://www.oracle.com/cloud/free/ → **Start for free**
2. Email + details. **Home Region: choose the region closest to you** (e.g. Mumbai/Hyderabad
   for India) — ⚠️ this can **never be changed** later.
3. Card + phone verification (no charge if you stay Always Free; temporary hold only).
4. Wait for activation email (~10–30 min), then sign in at https://cloud.oracle.com

## Step 2 — Create the VM
Compute → Instances → **Create instance**:
- Name: `apps-server`
- Image: **Ubuntu 24.04**
- Shape: **VM.Standard.A1.Flex → 2 OCPU, 12 GB RAM** (create only this size — bigger
  during the $300 trial gets deleted after trial ends if not resized)
- SSH keys: **Generate key pair**, download the **private key**, keep it safe (never share/commit)
- ✅ Tick **Assign a public IPv4 address**
- Create

**"Out of host capacity" error?** Normal for A1. Try another availability domain, retry at
different times/days. Fallback: shape **VM.Standard.E2.1.Micro** (1 GB RAM, usually available;
n8n-lite uses only ~57 MB).

## Step 3 — Open firewall ports
Networking → your VCN → Security Lists → add ingress rules (Source `0.0.0.0/0`, restrict
port 22 to your own IP if you can):
- `22` SSH
- `80`, `443` (for later HTTPS)
- `5678` n8n-lite, and your other apps' ports (e.g. `3000`, `3001`)

## Step 4 — Connect & install (on the VM)
From your PC (Windows PowerShell):
```bash
ssh -i "PATH\TO\your-key.key" ubuntu@YOUR_VM_PUBLIC_IP
```
On the VM:
```bash
sudo apt update && sudo apt install -y git
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
sudo apt install -y nodejs
sudo npm install -g pm2
```

## Step 5 — Run your apps
```bash
git clone https://github.com/devkrish201/n8nlite.git
cd n8nlite
pm2 start server.js --name n8nlite      # runs on port 5678
pm2 save && pm2 startup                  # auto-restart after reboot (run the command it prints)
```
Same for each other app: clone its repo, `pm2 start <entryfile> --name <appname>`,
set its port via env if needed. Open any app port in Step 3 first.

If the browser can't reach it but `curl localhost:5678/healthz` works **on the VM**,
open the VM's own firewall too:
```bash
sudo apt install -y iptables-persistent
sudo iptables -A INPUT -p tcp --dport 5678 -j ACCEPT   # repeat per app port
sudo netfilter-persistent save
```

## Step 6 — Use it
- n8n-lite: `http://YOUR_VM_PUBLIC_IP:5678` — always awake, no pings needed
- Persistent disk: workflows in `db.json` survive restarts
- Update an app: `cd <repo> && git pull && pm2 restart <name>`
- Monitoring: `pm2 list`, `pm2 logs <name>`
- Optional later: add a domain + Caddy reverse proxy for HTTPS on 80/443

## Warnings
- ⚠️ Never larger than 2 OCPU / 12 GB total A1, or instances get deleted after the trial.
- ⚠️ Home region is permanent. Choose the closest region with capacity.
- ⚠️ Oracle may reclaim a VM idle 7 days (<20% CPU/network/memory) — apps in daily use are
  fine, and your code is safe in GitHub so a rebuild takes ~10 min with this guide.
- 🔒 Never share/commit your private SSH key. Restrict port 22 to your IP when possible.
