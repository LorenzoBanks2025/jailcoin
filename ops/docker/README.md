# Deployment extras

The image and the service definitions live at the repository root: `Dockerfile` and
`docker-compose.yml`. This folder is for files that only a deployment needs, such as a reverse proxy
config (TLS, the allowlist, `TRUST_PROXY=1`) or a compose override for a staging host.

Do not put secrets here. The container reads them from the environment, and the database and the
pepper file stay on a volume.
