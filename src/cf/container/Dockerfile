# The agent image as an agent's Cloudflare Container runs it: the normal agent image, plus the
# cf-workspace-server that the container starts with. It restores /workspace, which starts empty
# there, then runs gamut-start (../objects/cloudflare-agent.ts). `npm run deploy:cf` builds the
# normal image under this tag first.
ARG AGENT_IMAGE=superagent-container:linux-amd64
FROM ${AGENT_IMAGE}

COPY --chown=claude:claude cf-workspace-server.mjs cf-workspace-service.mjs workspace-scan.mjs cold-files.mjs /opt/gamut/cloudflare/

# Container.start() cannot pick a user, so the image starts as root: gamut-start opens /dev/fuse
# for FUSE mounts, then drops to claude.
USER root

# Files that a start leaves in R2 show in /workspace through a mount the cf-workspace-server makes
# as claude (cold-files.mjs). rclone serves them to every user, as the kernel reads them as root,
# and the /workspace line lets claude lay the local disk over them: only root may mount otherwise.
RUN echo user_allow_other >> /etc/fuse.conf && \
    install -d -o claude -g claude /var/lib/gamut/cold /var/lib/gamut/cold/files /var/lib/gamut/cold/local /var/lib/gamut/cold/work /var/lib/gamut/cold/cache && \
    echo 'overlay /workspace overlay noauto,user,exec,lowerdir=/var/lib/gamut/cold/files,upperdir=/var/lib/gamut/cold/local,workdir=/var/lib/gamut/cold/work,redirect_dir=on,metacopy=on 0 0' >> /etc/fstab
