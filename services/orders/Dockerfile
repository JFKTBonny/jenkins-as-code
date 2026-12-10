# ---- build stage ------------------------------------------------------------
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY src/DotnetApp/DotnetApp.csproj src/DotnetApp/
RUN dotnet restore src/DotnetApp/DotnetApp.csproj
COPY src/ src/
RUN dotnet publish src/DotnetApp/DotnetApp.csproj -c Release -o /out --no-restore

# ---- runtime stage ----------------------------------------------------------
FROM mcr.microsoft.com/dotnet/aspnet:10.0

# Base images lag behind Ubuntu security updates (e.g. glibc
# CVE-2026-136270, fixed in 2.39-0ubuntu8.13): apply them at build time
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=build /out .

ENV PORT=8080 \
    DOTNET_EnableDiagnostics=0
USER 10001:10001
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["dotnet", "/app/DotnetApp.dll", "--healthcheck"]

ENTRYPOINT ["dotnet", "/app/DotnetApp.dll"]
