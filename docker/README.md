# VPS mode (Docker)

One container runs the Node server and the Python sidecar (pyicloud). Data (encrypted) lives in the `icloud-mcp-data` volume.
Needs Docker with Compose v2.24+ (the overlays use `ports: !override []`).

## Build and run

```sh
cd docker
cp .env.example .env
sed -i.bak "s/^ICLOUD_MCP_DATA_KEY=.*/ICLOUD_MCP_DATA_KEY=$(openssl rand -hex 32)/" .env && rm .env.bak
# edit .env: ICLOUD_MCP_PUBLIC_URL and the variables of your proxy (below)
```

Then pick one exposure option (the base service only listens on 127.0.0.1:3000):

| Option | Command | Extra `.env` | `ICLOUD_MCP_PUBLIC_URL` |
|---|---|---|---|
| Caddy (Let's Encrypt, needs a domain and ports 80/443) | `docker compose -f docker-compose.yml -f compose.caddy.yml up -d --build` | `ICLOUD_MCP_DOMAIN` | `https://<ICLOUD_MCP_DOMAIN>` |
| Tailscale Funnel (no domain, no open port) | `docker compose -f docker-compose.yml -f compose.tailscale.yml up -d --build` | `TS_AUTHKEY` | `https://icloud-mcp.<tailnet>.ts.net` |
| Cloudflare Tunnel (no open port) | `docker compose -f docker-compose.yml -f compose.cloudflared.yml up -d --build` | `TUNNEL_TOKEN` | the hostname set in the tunnel's Public hostname tab (service `http://icloud-mcp:3000`) |

Then sign in to Apple once (interactive, 2FA code):

```sh
docker compose exec -it icloud-mcp node dist/index.js setup --mode vps
```

Check: `docker compose ps` (healthy), `curl https://<your url>/healthz`.

## Multi-arch image

```sh
docker buildx build --platform linux/amd64,linux/arm64 -f docker/Dockerfile -t icloud-mcp-server:local .   # from the repo root
```

The sidecar's Python wheels are installed with `--require-hashes --only-binary=:all:` from `sidecar/requirements.lock`.

## Notes

- Never commit `.env`. The image holds no secret; `ICLOUD_MCP_DATA_KEY` only comes from `.env`.
- The container is read-only, non-root (uid 10001), without capabilities; only `/data`, `/tmp` and `/dev/shm` are writable.
- Update: `git pull`, then rerun the same `up -d --build`. The volume keeps the session.

## Uninstall

From the `docker` folder, with the same `-f` files you started with:

```sh
docker compose -f docker-compose.yml -f compose.caddy.yml down        # stops and removes the container; the data volume stays
docker compose -f docker-compose.yml -f compose.caddy.yml down -v     # also deletes the data volume (the encrypted Apple session)
docker rmi icloud-mcp-server:local                                    # optional: the image
```

Rootless Podman works the same with `podman compose` or `podman-compose`. Then remove the proxy entry you added (the Caddy vhost, the Tailscale Funnel or the Cloudflare Tunnel hostname) and, in your Apple account, revoke the app-specific password and the trusted-session entry at account.apple.com. The Apple session is not precious: `setup --mode vps` creates it again.
