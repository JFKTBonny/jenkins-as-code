# ---- build stage ------------------------------------------------------------
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY pom.xml .
RUN mvn -B -ntp dependency:go-offline
COPY src ./src
RUN mvn -B -ntp package -DskipTests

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
