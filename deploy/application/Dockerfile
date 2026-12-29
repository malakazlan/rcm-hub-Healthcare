# The application image: the product's code as the repository lays it out, run by plain
# `node`. Nothing is fetched while building: `pnpm deploy:context application` writes the
# folder this file is built in, with the installed packages in it.
FROM node@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# What the base has to fetch and to install with, the one folder that `node` owns, and all
# that runs with the rights of its owner or its group. The list of the base's packages stays
# (/var/lib/dpkg): a scan of the image reads it.
RUN set -eu; \
    rm /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack; \
    rm /usr/local/bin/yarn /usr/local/bin/yarnpkg; \
    rm -r /usr/local/lib/node_modules /opt/yarn-v1.22.22; \
    rm /usr/bin/apt /usr/bin/apt-get /usr/bin/dpkg /usr/bin/dpkg-deb; \
    rm -r /usr/lib/apt /home/node; \
    rm /usr/bin/su /usr/bin/mount /usr/bin/umount /usr/bin/passwd /usr/bin/chsh /usr/bin/chfn; \
    rm /usr/bin/newgrp /usr/bin/gpasswd /usr/bin/chage /usr/bin/expiry /usr/sbin/unix_chkpwd; \
    rm -r /var/local /var/mail

# The folder of the socket of each runner, at the runner's place and at the taker's. A new
# volume takes owner and rights from the place it is mounted at, so both have the same: the
# number of the runner, and the group of the taker, which the set-group bit gives the socket.
RUN set -eu; \
    install --directory --mode=0755 /run/rcm /run/rcm/work; \
    install --directory --owner=1107 --group=1106 --mode=2750 /run/rcm/work-fast /run/rcm/work/fast; \
    install --directory --owner=1108 --group=1106 --mode=2750 /run/rcm/work-normal /run/rcm/work/normal; \
    install --directory --owner=1109 --group=1106 --mode=2750 /run/rcm/work-bulk /run/rcm/work/bulk

COPY --chmod=0444 rcm-health.mjs /usr/local/lib/
# All of it is root's, and `node` may read it.
WORKDIR /app
COPY application/ ./

# The commit it is built from: `--build-arg BUILD=<hash>`.
ARG BUILD=dev
LABEL org.opencontainers.image.revision=$BUILD
# The server listens at every address of its container. Who publishes its port decides who
# reaches it.
ENV BUILD=$BUILD NODE_ENV=production LISTEN_HOST=0.0.0.0 PORT=4100

# The server by default. The database command is run from the same image, as the user that
# its role knocks as: `node packages/schema/src/command.ts <roles|migrate|check>`.
USER node
ENTRYPOINT []
CMD ["node", "apps/api/src/main.ts"]
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s --retries=3 CMD ["node", "/usr/local/lib/rcm-health.mjs"]
