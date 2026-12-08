# ---- build stage ------------------------------------------------------------
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY pom.xml .
RUN mvn -B -ntp dependency:go-offline
COPY src ./src
RUN mvn -B -ntp package -DskipTests

# ---- runtime stage ----------------------------------------------------------
FROM eclipse-temurin:21-jre-noble
WORKDIR /app
COPY --from=build /src/target/app.jar /app/app.jar

# Non-root user with a high UID (matches runAsUser in k8s/deployment.yaml)
USER 10001:10001
EXPOSE 8080
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=75 -Djava.io.tmpdir=/tmp"

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["java", "-jar", "/app/app.jar", "--healthcheck"]

ENTRYPOINT ["java", "-jar", "/app/app.jar"]
