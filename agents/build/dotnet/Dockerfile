FROM mcr.microsoft.com/dotnet/sdk:10.0

# Build image for services/dotnet (used through docker.image().inside).
# Adds the SonarQube scanner for .NET, which the pipeline used to
# `dotnet tool install` on every run, pinned here instead. It sits in
# /opt/dotnet-tools (on the PATH): the pipeline points DOTNET_CLI_HOME at the
# workspace, so a global tool under ~/.dotnet/tools would not be found.

ARG DOTNET_SONARSCANNER_VERSION=12.1.0

ENV PATH="${PATH}:/opt/dotnet-tools" \
    DOTNET_CLI_TELEMETRY_OPTOUT=1 \
    DOTNET_NOLOGO=1

RUN set -eux; \
    dotnet tool install --tool-path /opt/dotnet-tools dotnet-sonarscanner \
      --version "${DOTNET_SONARSCANNER_VERSION}"; \
    rm -rf /root/.nuget /tmp/*; \
    chmod -R a+rX /opt/dotnet-tools; \
    dotnet-sonarscanner --version | grep -q "SonarScanner for .NET"
