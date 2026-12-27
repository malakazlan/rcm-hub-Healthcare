# The database image: PostgreSQL and the pooler, run as two containers that share a socket.
# Its parts are those of pins.json. Nothing is fetched while building: `pnpm deploy:context
# database` writes the folder this file is built in.
FROM postgres@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579

COPY packages/ /tmp/packages/
RUN set -eu; cd /tmp/packages; \
    echo 'acbe0ab2f6e5b41aabf9e03b6a65ca3fb0d48aeccc4550c418e3349b3008360a  libcares2.deb' | sha256sum --check --strict; \
    echo '9a2a9a6c4ceaafe280f8f39ffa217bb50719c5e79feb75f412755c4036a76ca0  libevent.deb' | sha256sum --check --strict; \
    echo 'eb757b8565ac05ea0bd9d52349d989cdde4c27af2e7438bfdf76e6673ee7ef07c2ee3969b7fa59a8fd7418519b7a5f4a1c5fa55a4d98848bd4d1b7b378c612ff  pgbouncer.deb' | sha512sum --check --strict; \
    dpkg --install libcares2.deb libevent.deb pgbouncer.deb; \
    rm -r /tmp/packages

# The numbers are fixed: the socket tells PostgreSQL who knocks by number, across containers.
# The three that knock have the group of the socket as their own, so a container of another
# image reaches it with `--user 1101:1100`, `1102:1100` or `1104:1100`. No one else does.
RUN set -eu; \
    groupadd --gid 1100 rcm_socket; \
    useradd --uid 1101 --gid 1100 --no-create-home --home-dir / --shell /usr/sbin/nologin pgbouncer; \
    useradd --uid 1102 --gid 1100 --no-create-home --home-dir / --shell /usr/sbin/nologin rcm_release; \
    useradd --uid 1104 --gid 1100 --no-create-home --home-dir / --shell /usr/sbin/nologin rcm_keys_release; \
    usermod --append --groups rcm_socket postgres; \
    install --directory --owner=root --group=root --mode=0755 /run/rcm /run/rcm/certificates /etc/rcm; \
    install --directory --owner=postgres --group=rcm_socket --mode=0750 /run/rcm/socket

COPY --chmod=0444 pg_hba.conf pg_ident.conf postgresql.conf pgbouncer.ini pgbouncer_hba.conf pgbouncer_users.txt /etc/rcm/
COPY --chmod=0755 rcm-database rcm-pooler rcm-certificates rcm-health /usr/local/bin/

# No command by default: a container says which of the two it is. The pooler's runs with
# `--user pgbouncer`, and `rcm-certificates`, once at a deployment, with `--user root`.
USER postgres
WORKDIR /
ENTRYPOINT []
CMD []
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 CMD ["rcm-health"]
