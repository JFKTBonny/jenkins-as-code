# ---- build stage ------------------------------------------------------------
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
# Maven's resolver waits up to 30 minutes on a download that stalls
# mid-transfer, so one stuck connection to Maven Central froze the whole
# build for that long (seen 2026-12-10). Fail after 60 s of silence
# instead. (The HTTP retry count only covers connection resets.)
ENV MAVEN_ARGS="-Daether.connector.requestTimeout=60000 -Daether.connector.http.retryHandler.count=5"
COPY pom.xml .
COPY src ./src
# The local repository is a BuildKit cache that outlives each build, so
# rebuilds download only what changed instead of re-fetching everything
# from Maven Central (which throttles repeated clean downloads). This
# replaces the old "dependency:go-offline" layer, which also fetched
# plugins the build never runs (site, deploy...). The cache is not part
# of the image.
RUN --mount=type=cache,target=/root/.m2 mvn -B -ntp package -DskipTests

# ---- runtime stage ----------------------------------------------------------
FROM eclipse-temurin:21-jre-noble

# Base images lag behind Ubuntu security updates (e.g. glibc
# CVE-2026-136270, fixed in 2.39-0ubuntu8.13): apply them at build time
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /src/target/app.jar /app/app.jar

# Non-root user with a high UID (matches runAsUser in k8s/deployment.yaml)
USER 10001:10001
EXPOSE 8080
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=75 -Djava.io.tmpdir=/tmp"

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["java", "-jar", "/app/app.jar", "--healthcheck"]

ENTRYPOINT ["java", "-jar", "/app/app.jar"]
