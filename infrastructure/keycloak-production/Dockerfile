# Keycloak for hosted CaseDesk (Railway): the production realm, imported on first
# start, with its database in Supabase. Build from the repository root:
#   docker build -f infrastructure/keycloak-production/Dockerfile .
# Settings (see docs/HOSTED.md): KC_DB_URL, KC_DB_USERNAME, KC_DB_PASSWORD,
# KC_DB_SCHEMA, KC_HOSTNAME, KC_BOOTSTRAP_ADMIN_*, KEYCLOAK_ADMIN_CLIENT_SECRET,
# CASEDESK_WEB_URL.

FROM quay.io/keycloak/keycloak:26.1 AS build
# One instance: a local cache, no cluster discovery.
ENV KC_DB=postgres KC_HEALTH_ENABLED=true KC_CACHE=local
RUN /opt/keycloak/bin/kc.sh build

FROM quay.io/keycloak/keycloak:26.1
COPY --from=build /opt/keycloak/ /opt/keycloak/
# CASEDESK_WEB_URL and KEYCLOAK_ADMIN_CLIENT_SECRET are substituted at import.
COPY infrastructure/keycloak-production/gsm-casedesk-realm.json /opt/keycloak/data/import/gsm-casedesk-realm.json
# Railway terminates HTTPS and forwards plain HTTP with X-Forwarded-* headers.
ENV KC_HTTP_ENABLED=true \
    KC_HTTP_PORT=8080 \
    KC_PROXY_HEADERS=xforwarded \
    KC_DB_POOL_MAX_SIZE=5
EXPOSE 8080
ENTRYPOINT ["/opt/keycloak/bin/kc.sh"]
CMD ["start", "--optimized", "--import-realm"]
